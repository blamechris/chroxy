/**
 * Session lifecycle message handlers.
 *
 * Handles: list_sessions, switch_session, create_session, destroy_session,
 *          rename_session, subscribe_sessions, unsubscribe_sessions
 */
import { USER_SHELL_PROVIDER } from '@chroxy/protocol'
import { authorizedFor } from '../connection-authority.js'
import { isBoundClient } from '../environments/authority.js'
import { isPrincipalClient, refusePrincipalHandler } from '../principal-policy.js'
import { auditShellCreate } from '../shell-audit.js'
import { allowsAutoAtAdmission, validateCwdAllowed, broadcastFocusChanged, autoSubscribeOtherClients, buildSessionTokenMismatchPayload, sendError, sendSessionError, isSessionViewer, isUserShellSession, ALLOWED_PERMISSION_MODE_IDS } from '../handler-utils.js'
import { getRegistryForProvider, resolveRosterProvider } from '../models.js'
import { resolveDaemonDefaultProvider } from '../providers.js'
import { CODEX_SANDBOX_MODES } from '../codex-session.js'
import { isUserShellEnabled, isUserShellApprovalRequired, validateSessionArchivePolicy, writeSessionArchiveToConfig } from '../config.js'
import { getErrorMessage } from '../utils/error-message.js'
import { createLogger, loggerForSession } from '../logger.js'

const log = createLogger('ws')

function handleListSessions(ws, client, msg, ctx) {
  let sessions = ctx.sessions.sessionManager.listSessions()
  if (isBoundClient(client)) {
    sessions = sessions.filter(s => s.sessionId === client.boundSessionId)
  }
  ctx.transport.send(ws, { type: 'session_list', sessions, ...(msg.requestId ? { requestId: msg.requestId } : {}) })
}

const pendingDeviceSelections = new WeakMap()

function activateSessionForClient(client, sessionId, ctx, startingEntry) {
  ctx.transport.setActiveSession(client, sessionId)
  ctx.transport.subscribeClient(client, sessionId)
  // #4835: reconnect restores the device's active session. Bound clients
  // already resume their fixed session and have no preference to write.
  const deviceId = client.deviceInfo?.deviceId
  const preferences = ctx.services?.devicePreferences
  if (client.boundSessionId || !deviceId || !preferences) return

  let pending = pendingDeviceSelections.get(preferences)
  if (!startingEntry?._starting) {
    pending?.delete(deviceId)
    preferences.setActiveSessionId(deviceId, sessionId)
    return
  }

  // Keep the last usable choice while a new provider starts. A later switch
  // or create from any socket for this device supersedes this pending choice.
  if (!pending) {
    pending = new Map()
    pendingDeviceSelections.set(preferences, pending)
  }
  const selection = Symbol()
  pending.set(deviceId, selection)
  const manager = ctx.sessions.sessionManager
  void manager.awaitSessionStart(sessionId, null).then(({ ok }) => {
    if (pending.get(deviceId) !== selection) return
    pending.delete(deviceId)
    if (ok && client.activeSessionId === sessionId && manager.getSession(sessionId) === startingEntry) {
      preferences.setActiveSessionId(deviceId, sessionId)
    }
  })
}

function handleSwitchSession(ws, client, msg, ctx) {
  const targetId = msg.sessionId

  if (!targetId) {
    sendSessionError(ws, ctx, 'sessionId is required')
    return
  }

  // Enforce session token binding: if this client authenticated with a
  // pairing-issued session token that was bound to a specific session,
  // prevent them from switching to any other session.
  if (client.boundSessionId && client.boundSessionId !== targetId) {
    // #4828: session-scoped to the bound session — the binding-mismatch
    // warn belongs to the OWNER of `boundSessionId`, not the request target.
    loggerForSession('ws', client.boundSessionId).warn(`Client ${client.id} attempted to switch to session ${targetId} but is bound to ${client.boundSessionId}`)
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
      }),
    })
    return
  }

  const entry = ctx.sessions.sessionManager.getSession(targetId)
  if (!entry) {
    sendSessionError(ws, ctx, `Session not found: ${targetId}`)
    return
  }
  activateSessionForClient(client, targetId, ctx)
  // #4828: session-scoped — the switch is into `targetId`.
  loggerForSession('ws', targetId).info(`Client ${client.id} switched to session ${targetId}`)
  ctx.transport.send(ws, { type: 'session_switched', sessionId: targetId, name: entry.name, cwd: entry.cwd, conversationId: entry.session.resumeSessionId || null })
  ctx.transport.sendSessionInfo(ws, targetId)
  // #5555.3 — forceFull: a session SWITCH gets the authoritative full rebuild,
  // not a cursor delta. Background sessions accumulate live broadcasts in the
  // client's per-session message list while viewed elsewhere, so the replay
  // cursor lags and a delta would re-send/duplicate them. The connect handshake
  // (not this path) is where the cursor delta-replay win applies.
  ctx.transport.replayHistory(ws, targetId, { forceFull: true })
  // Re-send provider-scoped available_models so clients that switch from a
  // Claude session to a Codex/Gemini session (or vice-versa) update their
  // model dropdown immediately (#2956).
  //
  // #7759 — an entry that reports no provider used to tag this roster `null`,
  // which `getRegistryForProvider` answers with the CLAUDE registry and the
  // client files in its UNTAGGED bucket ("a pre-provider daemon"), then serves
  // to a session of any provider. Tag the daemon's resolved default instead —
  // `resolveDaemonDefaultProvider(config)`, the same value
  // `billingCanary.defaultProvider` carries to the ws-history senders (#8189:
  // was the raw `ctx.services.config?.provider` field, re-deriving the same
  // precedence by hand instead of calling the shared helper every other call
  // site of `resolveRosterProvider` already uses) — and resolve the registry
  // from that same name so the tag names whatever produced the rows. #7811 —
  // the permission-mode copy below now reads the SAME resolved roster
  // provider: a provider-less entry runs as the daemon default, so the
  // default's mode copy is the one that describes it.
  const switchProvider = entry.provider || null
  const switchRosterProvider = resolveRosterProvider(switchProvider, resolveDaemonDefaultProvider(ctx.services.config))
  const switchRegistry = getRegistryForProvider(switchRosterProvider)
  ctx.transport.send(ws, { type: 'available_models', models: switchRegistry.getModels(), defaultModel: switchRegistry.getDefaultModelId(), provider: switchRosterProvider })
  // #6638/#8224: the permission-mode roster (provider-tuned copy, Plan support)
  // is sent by `sendSessionInfo` above, tagged with the session's provider,
  // because `setActiveSession` made this session the client's active one.
  broadcastFocusChanged(client, targetId, ctx)
}

function handleCreateSession(ws, client, msg, ctx) {
  // #7977: an optional client-supplied correlation id, echoed on EVERY reply to
  // this create (success, shell-pending, and each error path). It is the only
  // thing that tells a create reply from the `session_switched` the daemon also
  // sends when it re-homes a client — which never carries one. Absent for old
  // clients; the reply is then byte-identical to before.
  const requestId = (typeof msg.requestId === 'string' && msg.requestId) ? msg.requestId : undefined
  const rid = requestId !== undefined ? { requestId } : {}
  const sendError = (message) => ctx.transport.send(ws, { type: 'session_error', message, ...rid })
  // Principal branch, BEFORE the bound refusal below (a principal carries a
  // sentinel binding, so it would otherwise be refused as a bound client). It
  // never falls into the host path and never touches the active session.
  if (isPrincipalClient(client)) return refusePrincipalHandler(ws, client, msg, ctx, null)
  if (client.boundSessionId) {
    // Enrich the error with the bound session's name so the client can render
    // a remediation hint ("This device is paired to session X — disconnect to
    // create new sessions.") rather than an opaque "Not authorized". See #2904.
    // Issue #2912: payload shape is unified across all SESSION_TOKEN_MISMATCH
    // call sites via buildSessionTokenMismatchPayload — every send site produces
    // `{code, message, boundSessionId, boundSessionName}` so clients never see
    // divergent shapes while branching on the code.
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
        message: 'Not authorized: client is bound to a specific session',
      }),
      ...rid,
    })
    return
  }

  const name = (typeof msg.name === 'string' && msg.name.trim()) ? msg.name.trim() : undefined
  const cwd = (typeof msg.cwd === 'string' && msg.cwd.trim()) ? msg.cwd.trim() : undefined
  const provider = (typeof msg.provider === 'string' && msg.provider.trim()) ? msg.provider.trim() : undefined
  const connectionId = (typeof msg.connectionId === 'string' && msg.connectionId.trim()) ? msg.connectionId.trim() : undefined
  const model = (typeof msg.model === 'string' && msg.model.trim()) ? msg.model.trim() : undefined
  const rawPermMode = (typeof msg.permissionMode === 'string' && msg.permissionMode.trim()) ? msg.permissionMode.trim() : undefined
  const permissionMode = rawPermMode && ALLOWED_PERMISSION_MODE_IDS.has(rawPermMode) ? rawPermMode : undefined
  const worktree = msg.worktree === true ? true : undefined
  const sandbox = (msg.sandbox && typeof msg.sandbox === 'object' && !Array.isArray(msg.sandbox)) ? msg.sandbox : undefined
  // #6638: per-session codex sandbox mode. Schema-gated to the valid enum; the
  // guard keeps an unexpected value from reaching the session (→ env/default).
  const rawCodexSandbox = (typeof msg.codexSandbox === 'string' && msg.codexSandbox.trim()) ? msg.codexSandbox.trim() : undefined
  const codexSandbox = rawCodexSandbox && CODEX_SANDBOX_MODES.includes(rawCodexSandbox) ? rawCodexSandbox : undefined
  const environmentId = (typeof msg.environmentId === 'string' && msg.environmentId.trim()) ? msg.environmentId.trim() : undefined
  // #4208: opt-in TUI flag — preserve strict booleans so an explicit `false`
  // can override a server-wide `defaultSkipPermissions: true` on a per-session
  // basis. Anything non-boolean (undefined, null, string, etc.) falls through
  // to the SessionManager default rather than overriding it. Server-side this
  // is a no-op for non-TUI providers (ClaudeTuiSession is the only constructor
  // that honours it); we don't gate by provider here — the SessionManager
  // forwards via providerOpts and non-TUI providers ignore the unknown key.
  const skipPermissions = typeof msg.skipPermissions === 'boolean' ? msg.skipPermissions : undefined
  // Mailbox: optional AGENT_COMM_ID to auto-register for this session (#5914
  // follow-up). Trim here; SessionManager.registerAgentCommId (reached via
  // createSession) is the authoritative validator — it re-trims and no-ops on a
  // control-char / over-200-char id, so a bad value silently skips registration
  // rather than failing the create.
  const agentCommId = (typeof msg.agentCommId === 'string' && msg.agentCommId.trim()) ? msg.agentCommId.trim() : undefined
  // Note: isolation is accepted in the schema but always derived server-side
  // from the actual session state (provider capabilities, worktree, sandbox).

  if (worktree && !cwd) {
    sendError('Worktree requires an explicit CWD')
    return
  }

  if (cwd) {
    const cwdError = validateCwdAllowed(cwd, ctx.services.config)
    if (cwdError) {
      sendError(cwdError)
      return
    }
  }

  // Resolve environment container details if environmentId is specified
  let envOpts = {}
  if (environmentId) {
    if (!ctx.services.environmentManager) {
      sendError('Environment management is not enabled')
      return
    }
    try {
      const info = ctx.services.environmentManager.getContainerInfo(environmentId)
      envOpts = {
        provider: 'docker-sdk',
        // #7552: carry the environment ID itself, not only the container it
        // resolves to. SessionManager tags the environment with the new session
        // id (and untags it on teardown), which is what makes the dashboard's
        // "Disconnect all sessions first" destroy guard able to engage at all —
        // before this, `EnvironmentInfo.sessions` was `[]` at runtime forever.
        // Both create paths carry it: the deferred user-shell approval path
        // replays this exact `createOptions` object.
        environmentId,
        containerId: info.containerId,
        containerUser: info.containerUser,
        containerCliPath: info.containerCliPath,
      }
    } catch (err) {
      sendError(err.message)
      return
    }
  }

  // #6277 — build the create options + audit identity ONCE; both the synchronous
  // path and the host-approval deferred path replay the identical create.
  // `requestId` doubles as the naming idempotency key: a retried create (same id) is answered
  // with the same reserved project number instead of burning another one.
  const createOptions = {
    name, cwd, provider, connectionId, model, permissionMode, worktree, sandbox, codexSandbox, skipPermissions, agentCommId,
    ...(!allowsAutoAtAdmission(client, ctx.services.config) ? { allowAuto: false } : {}),
    ...(name && msg.nameExplicit === true ? { nameOrigin: 'explicit' } : {}),
    ...(requestId !== undefined ? { nameIdempotencyKey: requestId } : {}),
    ...envOpts,
  }
  // Admission is decided on what the create will actually run: the FINAL create
  // options (an environment replaces the provider), resolved by the
  // SessionManager the same way createSession resolves them (an omitted
  // provider is the daemon default, a connection names its runtime). A route
  // that cannot be resolved is refused here, before any approval is held, with
  // the error creation would have thrown.
  const sessionManager = ctx.sessions.sessionManager
  let isUserShell
  if (typeof sessionManager?.classifyCreateRoute === 'function') {
    const route = sessionManager.classifyCreateRoute({
      provider: createOptions.provider,
      connectionId: createOptions.connectionId,
      model: createOptions.model,
    })
    if (route.error) {
      const payload = { type: 'session_error', message: route.error.message, ...rid }
      if (route.error.code) payload.code = route.error.code
      ctx.transport.send(ws, payload)
      return
    }
    isUserShell = route.userShell === true
  } else {
    isUserShell = createOptions.provider === USER_SHELL_PROVIDER
  }

  // #5985b (epic #5982): a user-shell session spawns the operator's $SHELL
  // (arbitrary host code execution). Require the PRIMARY token class — strictly
  // NOT any pairing-issued token (an unbound linking-mode pairing token is
  // host-authority for ordinary ops but must NOT reach a root shell; swarm-audit
  // finding C1). The `userShell.enabled` flag is separately enforced as the
  // authoritative gate in SessionManager.createSession (covers every spawn
  // path); this is the token-class half, surfaced early with a clean code.
  if (isUserShell && client.isPrimaryToken !== true) {
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'PRIMARY_TOKEN_REQUIRED',
      message: 'A user-shell session requires the primary token. Pairing-issued tokens (paired devices) cannot create a shell.',
      ...rid,
    })
    return
  }

  // #6004 (epic #5982): require the CURRENT token, not a grace/previous one.
  // After a scheduled rotation the old primary token stays valid through the
  // grace window, and a connection authed with it keeps isPrimaryToken===true —
  // so without this check it could create a NEW user-shell with that grace token,
  // re-establishing shell access the rotation was meant to wind down. (Scheduled
  // rotation keeps live shells; only revoke severs them — and revoke also
  // de-auths the connection, so this gate is specifically the scheduled-rotation
  // residual.) Gate on the connection's auth token still being the current token.
  // Skipped when no TokenManager exists (--no-auth: local trust, the create
  // proceeds). The method guard tolerates test ctx mocks that stub
  // services.tokenManager.
  if (isUserShell) {
    const tokenManager = ctx.services?.tokenManager
    if (tokenManager && typeof tokenManager.isCurrentToken === 'function' &&
        !tokenManager.isCurrentToken(client.authToken)) {
      ctx.transport.send(ws, {
        type: 'session_error',
        code: 'CURRENT_TOKEN_REQUIRED',
        message: 'A user-shell session requires the current token. The token was rotated — reconnect with the new token to open a shell.',
        ...rid,
      })
      return
    }
  }

  // Capture the audit identity at REQUEST time: the deferred (approved) path may
  // run after the requesting socket is gone, so it can't read a live `client`.
  // tokenClass is always 'primary' today — the gate above rejects every
  // non-primary class — but the ternary future-proofs a widened authz.
  const audit = {
    isUserShell,
    tokenClass: client.isPrimaryToken === true ? 'primary' : 'pairing',
    deviceName: client.deviceInfo?.deviceName,
    clientId: client.id,
    requestId,
  }

  // #6277 — host-local per-spawn approval gate. When `userShell.requireApproval`
  // is on, HOLD the spawn instead of creating it: log a one-time id for the host
  // operator and tell the requester it's pending. The create happens ONLY when
  // the host approves out-of-band (loopback `/api/shell/approve` or
  // `chroxy shell approve <id>`), which replays finalizeShellCreate directly — so
  // this handler is the sole gate and the deferred path never re-enters it.
  // Only HOLD a spawn that would actually be allowed: when userShell.enabled is
  // false the create is rejected upstream by SessionManager anyway, so gating it
  // here would log + hold a doomed approval that 500s on approve (a non-sensical
  // enabled:false + requireApproval:true combo).
  if (isUserShell && isUserShellEnabled(ctx.services?.config) && isUserShellApprovalRequired(ctx.services?.config)) {
    const store = ctx.services?.shellApprovalStore
    if (!store) {
      // Fail-closed: approval is required but the service isn't wired.
      sendError('User-shell approval is required but the approval service is unavailable')
      return
    }
    const { approvalId } = store.createPendingApproval({
      clientId: client.id,
      createSessionOptions: createOptions,
      tokenClass: audit.tokenClass,
      deviceName: audit.deviceName,
      hint: cwd || name || null,
      requestId,
    })
    log.warn(`[shell-approval] user-shell spawn HELD pending host approval — id=${approvalId} client=${client.id} cwd=${cwd || '(default)'} device=${audit.deviceName || '(unknown)'}. Approve on the host with: chroxy shell approve ${approvalId}`)
    ctx.transport.send(ws, { type: 'shell_pending_approval', approvalId, hint: cwd || name || undefined, ...rid })
    return
  }

  try {
    finalizeShellCreate(ws, client, createOptions, ctx, audit)
  } catch (err) {
    // Surface error code (e.g. PROVIDER_BINARY_NOT_FOUND,
    // PROVIDER_CREDENTIAL_MISSING) so the client can render an actionable
    // hint instead of an opaque message. See #2962.
    const payload = { type: 'session_error', message: err.message, ...rid }
    if (err.code) payload.code = err.code
    ctx.transport.send(ws, payload)
  }
}

/**
 * #6277 — the post-create sequence, shared by the synchronous create path AND
 * the host-approval deferred path. Creates the session exactly once, audits a
 * user-shell spawn, sends the create confirmation to the requester, and
 * broadcasts the new session to everyone else.
 *
 * `ws`/`client` MAY be null: the deferred path runs at approval time, by which
 * point the requesting socket may have disconnected — the create + audit +
 * broadcasts to OTHER clients still complete; only the "notify the requester"
 * steps are skipped. The audit identity is passed in (captured at request time)
 * rather than read off a possibly-gone `client`. Throws on a createSession
 * failure (the caller maps it to a session_error / HTTP 500).
 *
 * @param {WebSocket|null} ws
 * @param {object|null} client
 * @param {object} createOptions - SessionManager.createSession options
 * @param {object} ctx
 * @param {{isUserShell:boolean, tokenClass:string, deviceName?:string, clientId:string}} audit
 * @returns {string} the created sessionId
 */
export function finalizeShellCreate(ws, client, createOptions, ctx, audit) {
  const sessionId = ctx.sessions.sessionManager.createSession(createOptions)
  const entry = ctx.sessions.sessionManager.getSession(sessionId)
  if (client) activateSessionForClient(client, sessionId, ctx, entry)
  // #5985 audit — a user-shell spawn is host code execution; record who opened
  // it (token class + client id/device), where, and which shell, so shell usage
  // is traceable. The matching destroy entry is emitted by SessionManager.
  if (audit.isUserShell) {
    auditShellCreate({
      sessionId,
      clientId: audit.clientId,
      tokenClass: audit.tokenClass,
      cwd: entry?.cwd,
      shell: entry?.session?._shellPath,
      deviceName: audit.deviceName,
    })
  }
  // #5553: disclose the resolved per-repo session preset on the create
  // confirmation so the client can show the "repo preset applied" badge and
  // stage the seed EDITABLE into the composer (never auto-sent). The preamble
  // TEXT never crosses the wire — only its length + seed + trust metadata.
  const sessionSwitched = {
    type: 'session_switched',
    sessionId,
    name: entry.name,
    cwd: entry.cwd,
    conversationId: entry.session.resumeSessionId || null,
    agentConnection: entry.agentConnection,
  }
  // #7977: echo the create's correlation id. Only this create-confirm carries
  // one; every re-home/switch `session_switched` stays id-less by construction.
  if (audit.requestId) sessionSwitched.requestId = audit.requestId
  const preset = typeof ctx.sessions.sessionManager.getSessionPreset === 'function'
    ? ctx.sessions.sessionManager.getSessionPreset(sessionId)
    : null
  if (preset) sessionSwitched.sessionPreset = preset
  if (ws) {
    ctx.transport.send(ws, sessionSwitched)
    ctx.transport.sendSessionInfo(ws, sessionId)
  }
  ctx.transport.broadcastSessionList()
  autoSubscribeOtherClients(sessionId, ws, ctx)
  if (client) broadcastFocusChanged(client, sessionId, ctx)
  return sessionId
}

async function handleDestroySession(ws, client, msg, ctx) {
  // Principal branch: the target resolves through principalMaySee, never the host path.
  if (isPrincipalClient(client)) return refusePrincipalHandler(ws, client, msg, ctx, 'drive')
  const targetId = msg.sessionId
  const reject = (code, message) => msg.requestId
    ? sendError(ws, msg.requestId, code, message, undefined, ctx)
    : sendSessionError(ws, ctx, message)

  if (client.boundSessionId && client.boundSessionId !== targetId) {
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
      }),
      ...(msg.requestId ? { requestId: msg.requestId } : {}),
    })
    return
  }

  const targetEntry = ctx.sessions.sessionManager.getSession(targetId)
  if (!targetEntry) {
    reject('SESSION_NOT_FOUND', `Session not found: ${targetId}`)
    return
  }

  if (ctx.sessions.sessionManager.listSessions().length <= 1) {
    reject('LAST_SESSION', 'Cannot destroy the last session')
    return
  }

  if (ctx.sessions.sessionManager.isSessionLocked?.(targetId)) {
    reject('SESSION_LOCKED', 'Session is being modified by another operation')
    return
  }

  // #5695: never tear down a session while it is actively streaming
  // or has pending background shells — that orphans the
  // in-flight turn and can lose uncommitted worktree work. The CLI won't delete
  // the session you're running in either. Interrupt first, then delete.
  if (targetEntry.session?.isRunning) {
    // #5710: force escape hatch. A wedged session whose `isRunning` is stuck true
    // (a crashed provider that never emits turn-end, or a leaked background-shell
    // tracker entry) could otherwise NEVER be deleted from any client. When the
    // client sends `force: true` (gated behind an explicit "delete anyway?"
    // confirm), bypass the guard and proceed — logged loudly so a forced teardown
    // of a genuinely-running session is auditable.
    if (msg.force === true) {
      log.warn(`Close requested for running session ${targetId} (client ${client.id}) — bypassing only the #5695 busy guard`)
    } else {
      reject('SESSION_RUNNING', 'Cannot destroy a session while it is running — interrupt it first, then delete.')
      return
    }
  }

  const manager = ctx.sessions.sessionManager
  // #10415: force consents only to interrupting a running turn. Even older
  // clients that omit requireCleanWorktree need the locked check and
  // non-forced cleanup. Never fall back to unchecked worktree removal.
  const refuseWorktreeClose = () => reject('UNSAVED_WORKTREE_WORK',
    'Session kept open. The worktree has local work or could not be checked. ' +
    'Save changes, move untracked or ignored files to safety, and keep unpushed commits on a branch. Check the worktree before closing again.')
  let destroyed
  let retained = false
  try {
    if (typeof manager.destroySessionLocked === 'function') {
      destroyed = await manager.destroySessionLocked(targetId, {
        isAuthorized: authorizedFor(ctx, client),
        requireCleanWorktree: true,
        // Legacy UI closes omitted the condition. Current UI closes opt into
        // keeping the session's working folder. Clean-only callers stay strict.
        retainOnClose: !msg.requireCleanWorktree || msg.keepIsolatedWorktree === true,
        onWorktreeRetained: () => { retained = true },
      })
    } else {
      if (targetEntry.worktreePath) return refuseWorktreeClose()
      destroyed = manager.destroySession(targetId)
    }
  } catch (err) {
    if (err?.code === 'WORKTREE_RETENTION_FAILED') {
      return reject(err.code, 'Session kept open. Could not confirm worktree retention. Back up your files before trying again.')
    }
    if (err?.code !== 'UNSAVED_WORKTREE_WORK') throw err
    return refuseWorktreeClose()
  }
  if (destroyed === false) {
    reject('SESSION_NOT_FOUND', `Session not found: ${targetId}`)
    return
  }
  ctx.transport.clearPrimary(targetId)

  const firstId = ctx.sessions.sessionManager.firstSessionId
  for (const [clientWs, c] of ctx.transport.clients) {
    // #5563: index-maintaining helpers — unsubscribe every client from the
    // destroyed session, and re-home any client that was actively viewing it.
    ctx.transport.unsubscribeClient(c, targetId)
    // A session-bound client is scoped to its bound session and is never moved
    // onto another one: it keeps its unsubscribe and the `session_destroyed`
    // broadcast below, but gets no `session_switched`, session info, replay or
    // focus change for `firstId`. Same rule as the checkpoint-restore re-home
    // (checkpoint-handlers.js, #5700), which also leaves `activeSessionId` as is.
    if (isBoundClient(c)) {
      // The one session a bound client may be active on is gone: clear it so the
      // client is left on no session rather than on (and indexed under) a
      // destroyed one. A client bound to a different session is untouched.
      if (c.boundSessionId === targetId) ctx.transport.setActiveSession(c, null)
      continue
    }
    if (c.authenticated && c.activeSessionId === targetId) {
      ctx.transport.setActiveSession(c, firstId)
      const entry = ctx.sessions.sessionManager.getSession(firstId)
      if (entry) {
        ctx.transport.send(clientWs, { type: 'session_switched', sessionId: firstId, name: entry.name, cwd: entry.cwd, conversationId: entry.session.resumeSessionId || null })
        ctx.transport.sendSessionInfo(clientWs, firstId)
        // #5555.3 — forced re-home after a destroy: authoritative full rebuild.
        ctx.transport.replayHistory(clientWs, firstId, { forceFull: true })
      }
      broadcastFocusChanged(c, firstId, ctx)
    }
  }

  ctx.transport.broadcast({ type: 'session_destroyed', sessionId: targetId })
  ctx.transport.broadcastSessionList()
  if (retained) {
    // After re-homing, so the notice is not lost with the closing session.
    ctx.transport.send(ws, {
      type: 'server_status',
      message: `Session closed. Chroxy skipped folder cleanup. Look for worktrees/${targetId} in the server's Chroxy data directory.`,
    })
  }
  if (msg.requestId) {
    ctx.transport.send(ws, { type: 'session_action_ack', requestId: msg.requestId, sessionId: targetId })
  }
}

function handleRenameSession(ws, client, msg, ctx) {
  const targetId = msg.sessionId

  if (client.boundSessionId && client.boundSessionId !== targetId) {
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
      }),
    })
    return
  }

  const newName = (typeof msg.name === 'string' && msg.name.trim()) ? msg.name.trim() : null
  if (!newName) {
    sendSessionError(ws, ctx, 'Name is required')
    return
  }
  if (ctx.sessions.sessionManager.isSessionLocked?.(targetId)) {
    sendSessionError(ws, ctx, 'Session is being modified by another operation')
    return
  }

  const doRename = typeof ctx.sessions.sessionManager.renameSessionLocked === 'function'
    ? () => ctx.sessions.sessionManager.renameSessionLocked(targetId, newName, { isAuthorized: authorizedFor(ctx, client) })
    : async () => ctx.sessions.sessionManager.renameSession(targetId, newName)

  doRename().then(success => {
    if (success) {
      ctx.transport.broadcastSessionList()
    } else {
      sendSessionError(ws, ctx, `Session not found: ${targetId}`)
    }
  }).catch(err => {
    sendSessionError(ws, ctx, err.message)
  })
}

function handleSubscribeSessions(ws, client, msg, ctx) {
  const newlySubscribed = []
  for (const sid of msg.sessionIds) {
    // Bound clients can only subscribe to their bound session
    if (client.boundSessionId && client.boundSessionId !== sid) continue
    if (ctx.sessions.sessionManager.getSession(sid)) {
      if (!client.subscribedSessionIds.has(sid)) {
        newlySubscribed.push(sid)
      }
      // #5563: index-maintaining helper.
      ctx.transport.subscribeClient(client, sid)
    }
  }
  ctx.transport.send(ws, {
    type: 'subscriptions_updated',
    subscribedSessionIds: [...client.subscribedSessionIds],
    ...(msg.requestId ? { requestId: msg.requestId } : {}),
  })
  for (const sid of newlySubscribed) {
    ctx.transport.sendSessionInfo(ws, sid)
    // #9924 — a BACKGROUND replay, bounded: the mobile app subscribes to every
    // session it is not showing on each `session_list`, and a full replay of
    // each one is what evicted a phone on a slow tunnel in a loop. It gets the
    // auth-time cursor delta (only on the session's first replay this
    // connection, so no live frame can have outrun the cursor) or a full rebuild
    // of the newest entries, which replaces whatever stale state it held, the
    // same authoritative replace the old forced full replay gave. Opening the
    // session (`switch_session` above) replays it in full. Never a tail for a
    // session this socket already holds in full: the app's first `session_list`
    // after a connect arrives before `session_switched`, so this list can name
    // the ACTIVE session, and `replayHistory` sends that one nothing (or its
    // ordinary foreground replay) instead. Same gates as before: only sessions
    // that passed the bound-session check above reach here.
    ctx.transport.replayHistory(ws, sid, { background: true })
  }
}

function handleUnsubscribeSessions(ws, client, msg, ctx) {
  for (const sid of msg.sessionIds) {
    if (sid !== client.activeSessionId) {
      // #5563: index-maintaining helper. (The guard keeps the active session
      // subscribed; the helper would also keep it indexed via activeSessionId,
      // but preserving the explicit subscription matches prior behaviour.)
      ctx.transport.unsubscribeClient(client, sid)
    }
  }
  ctx.transport.send(ws, {
    type: 'subscriptions_updated',
    subscribedSessionIds: [...client.subscribedSessionIds],
  })
}

// #5835 Phase 1: opt the client IN to a session's live PTY mirror. Only clients
// in `terminalSessionIds` receive `terminal_output` (ws-forwarding's filter), so
// a Chat-tab client never pays for raw bytes it isn't rendering. A bound client
// may only watch its own session, mirroring handleSubscribeSessions.
function handleTerminalSubscribe(ws, client, msg, ctx) {
  const sid = msg.sessionId
  if (client.boundSessionId && client.boundSessionId !== sid) return
  // Parity with handleSubscribeSessions: only track a REAL session, so a client
  // can't grow terminalSessionIds unboundedly with junk ids.
  const entry = ctx?.sessions?.sessionManager?.getSession?.(sid)
  if (!entry) return
  // #5985b (epic #5982): subscribing to a user-shell PTY streams raw shell
  // output (live exfil of whatever the operator types/sees), so it requires the
  // PRIMARY token class — not merely the session-scoped viewer check (audit C4).
  // Silent reject, consistent with the other observer rejections here.
  if (isUserShellSession(entry) && client.isPrimaryToken !== true) return
  if (!client.terminalSessionIds) client.terminalSessionIds = new Set()
  const alreadySubscribed = client.terminalSessionIds.has(sid)
  client.terminalSessionIds.add(sid)
  // #5837: re-evaluate the coalescer gate only on an ACTUAL new subscription
  // (symmetric with terminal_unsubscribe, which syncs only when it removed one) —
  // a re-subscribe is a no-op for the gate. This may be the first viewer → ON.
  if (!alreadySubscribed) ctx?.transport?.syncTerminalMirror?.(sid)
  // #5835 Phase 2: tell the new subscriber the authoritative PTY size up front so
  // it can letterbox to the right grid immediately (the size may already differ
  // from the default if another viewer resized it). Gate on the same viewing
  // scope as the broadcast (#5840 review) — opting into a terminal you aren't
  // viewing must not leak its size / that it's a claude-tui session. Only
  // claude-tui sessions have a live PTY / getTerminalSize; others don't send this.
  if (isSessionViewer(client, sid) && typeof entry.session?.getTerminalSize === 'function') {
    const size = entry.session.getTerminalSize()
    ctx.transport.send(ws, { type: 'terminal_size', sessionId: sid, cols: size.cols, rows: size.rows })
  }
}

// #5835 Phase 2: request a resize of a session's live PTY (the remote-viewer
// mirror). The PTY has ONE size, so only the session's primary owner may drive
// it — observers ride along and re-letterbox to the `terminal_size` the server
// broadcasts back (an unclaimed session is open to its first/only viewer, which
// is the single-operator dashboard case). resizeTerminal clamps + records the
// size and emits terminal_resize, which ws-forwarding broadcasts to every
// terminal subscriber. Silent reject: an observer simply doesn't drive the size.
function handleTerminalResize(ws, client, msg, ctx) {
  const sid = msg.sessionId
  if (client.boundSessionId && client.boundSessionId !== sid) return
  const entry = ctx?.sessions?.sessionManager?.getSession?.(sid)
  if (!entry) return
  // #5985b (epic #5982): resizing a user-shell PTY requires the PRIMARY token
  // class (audit C4) — a paired device must not drive a root shell's grid.
  if (isUserShellSession(entry) && client.isPrimaryToken !== true) return
  // Must be viewing the session to mutate its shared PTY (#5840 review): a
  // non-viewer who merely knows the id must not be able to resize the grid or
  // spam terminal_size at real viewers, even when the session is unclaimed.
  if (!isSessionViewer(client, sid)) return
  const primary = ctx.transport.getPrimary?.(sid)
  if (primary && primary !== client.id) return
  if (typeof entry.session?.resizeTerminal !== 'function') return
  // Return value unused: resizeTerminal emits terminal_resize, which
  // ws-forwarding broadcasts back as terminal_size. A no-op (unchanged size)
  // returns null and simply emits nothing — nothing for the handler to do.
  entry.session.resizeTerminal(msg.cols, msg.rows)
}

// #6313: request a fresh repaint of a session's live PTY mirror — recovery for a
// WS-backpressure-dropped terminal_output frame that silently desynced the xterm
// grid (and, since the mirror is interactive, left keystrokes landing at the
// wrong cursor). The repaint mutates the shared PTY (a SIGWINCH grid size-toggle
// that makes the shell/TUI redraw), so authority mirrors terminal_resize exactly:
// a session viewer, primary-owner gated, and user-shell primary-token gated.
// Silent reject — an observer simply can't drive a repaint.
function handleTerminalResync(ws, client, msg, ctx) {
  const sid = msg.sessionId
  if (client.boundSessionId && client.boundSessionId !== sid) return
  const entry = ctx?.sessions?.sessionManager?.getSession?.(sid)
  if (!entry) return
  if (isUserShellSession(entry) && client.isPrimaryToken !== true) return
  if (!isSessionViewer(client, sid)) return
  const primary = ctx.transport.getPrimary?.(sid)
  if (primary && primary !== client.id) return
  if (typeof entry.session?.forceTerminalRepaint !== 'function') return
  entry.session.forceTerminalRepaint()
}

// #5835 Phase 1: opt the client OUT of a session's live PTY mirror (e.g. the
// dashboard leaving the Output tab). Idempotent.
function handleTerminalUnsubscribe(ws, client, msg, ctx) {
  if (!client.terminalSessionIds) return
  if (!client.terminalSessionIds.delete(msg.sessionId)) return
  // #5837: this may have been the LAST subscriber — turn the coalescer off if so.
  ctx?.transport?.syncTerminalMirror?.(msg.sessionId)
}

// #3404: mobile app sends this when foreground/background state changes so
// the server can suppress idle/completion pushes only for foreground viewers.
// Backgrounded clients with still-alive sockets must NOT be treated as active
// viewers — otherwise the OS keepalive grace period causes false-negative
// notifications and breaks the phone-first workflow.
function handleClientVisible(ws, client, msg) {
  client.visible = msg.visible !== false
}

// #5563 (blocker for #5281 shared-session join): explicit primary claim /
// hand-off. v1 ownership semantics:
//   - First client to claim an UNCLAIMED session becomes its primary; every
//     other subscriber stays an observer (read-only — the input_conflict gate
//     rejects observer input while the session is running).
//   - A claim against a session ANOTHER client already owns is REJECTED unless
//     `force: true` — an explicit operator-driven hand-off / take-over. This is
//     the observe-only guarantee that lets N>2 clients share a session safely.
//   - On the primary disconnecting, the slot is cleared (nobody-until-claim) by
//     the departure path, NOT auto-promoted to an observer.
// The actual mutation + role broadcast (`session_role` + legacy
// `primary_changed`) happens in ws-server's _claimPrimary; this handler only
// validates binding and turns a rejection into a client-facing error.
function handleClaimPrimary(ws, client, msg, ctx) {
  const targetId = msg.sessionId
  if (!targetId) {
    sendSessionError(ws, ctx, 'sessionId is required')
    return
  }

  // Bound clients (paired to a single session) may only claim that session.
  if (client.boundSessionId && client.boundSessionId !== targetId) {
    loggerForSession('ws', client.boundSessionId).warn(`Client ${client.id} attempted to claim primary on session ${targetId} but is bound to ${client.boundSessionId}`)
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
      }),
    })
    return
  }

  if (!ctx.sessions.sessionManager.getSession(targetId)) {
    sendSessionError(ws, ctx, `Session not found: ${targetId}`)
    return
  }

  const force = msg.force === true
  const res = ctx.transport.claimPrimary(targetId, client.id, { force })
  if (res.rejected) {
    // Another client owns the session and this was not a forced hand-off.
    // Surface as an input_conflict so existing dashboards render the same
    // calm "another device is driving" notice they already show for the
    // in-flight cross-device send conflict (#5281 ①.3).
    ctx.transport.send(ws, {
      type: 'session_error',
      category: 'input_conflict',
      sessionId: targetId,
      message: 'Another device is the primary for this session. Request a hand-off or wait for it to release.',
      code: 'PRIMARY_HELD',
      primaryClientId: res.primaryClientId,
    })
    return
  }
  // Success (claimed/handed-off) or no-op (already primary). In both cases tell
  // THIS client its authoritative role so a no-op claim still resolves any
  // optimistic local "am I primary?" state.
  ctx.transport.send(ws, {
    type: 'session_role',
    sessionId: targetId,
    primaryClientId: ctx.transport.getPrimary(targetId) ?? null,
  })
}

/**
 * #7625 — the parked failed-restore roster.
 *
 * REFUSES pairing-bound clients, matching `list_environments` (#7596) rather
 * than redacting. Each row carries `cwd` (an absolute host path) plus the
 * provider and error detail for a session the bound token is not scoped to,
 * and a bound token learns nothing host-level. The roster is also, literally,
 * a list of sibling sessions — the thing the bearer-token doc forbids a bound
 * token from enumerating.
 *
 * The gate runs FIRST, before any SessionManager lookup, so the refusal cannot
 * be used to distinguish "there are failed restores" from "there are none".
 */
function handleListFailedRestores(ws, client, _msg, ctx) {
  if (isBoundClient(client)) {
    // A DEGRADED snapshot of this survey's own type, not a session_error —
    // the §4 survey shape. `session_error` also carries no `code` field, so a
    // refusal sent that way could not name the reason at all.
    ctx.transport.send(ws, {
      type: 'failed_restores_list',
      generatedAt: new Date().toISOString(),
      restores: [],
      refused: true,
      code: 'FAILED_RESTORES_LIST_FORBIDDEN_BOUND_CLIENT',
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  const restores = typeof sm.getFailedRestores === 'function' ? sm.getFailedRestores() : []
  ctx.transport.send(ws, { type: 'failed_restores_list', generatedAt: new Date().toISOString(), restores })
}

/**
 * #7625 — retry one parked failed restore.
 *
 * AUTHORITY: the UNBOUND bar, not strict primary. Per the bearer-token doc's §9
 * step 4 the question is "can a caller choose a binary, argv, or environment
 * this daemon will spawn?" — and here it cannot: the only caller-supplied value
 * is a sessionId, while the provider, cwd, model and every spawn input come
 * from the entry the daemon itself persisted. That makes this
 * `destroy_environment` (acts on state that already exists) rather than
 * `create_environment` (caller-chooses cwd/name/limits, hence strict primary).
 * The daemon already performs exactly this restore at every boot with no token
 * involved at all.
 *
 * Bound clients are refused before the lookup, for the same existence-oracle
 * reason as the list above. The user-shell refusal lives in SessionManager, so
 * it covers callers other than this handler.
 */
async function handleRetryFailedRestore(ws, client, msg, ctx) {
  const sessionId = typeof msg?.sessionId === 'string' ? msg.sessionId : ''
  if (isBoundClient(client)) {
    // Refused BEFORE the sessionId is even validated, let alone looked up, so
    // the reply cannot distinguish a real parked id from a fabricated one.
    ctx.transport.send(ws, {
      type: 'retry_failed_restore_result',
      sessionId,
      ok: false,
      code: 'RETRY_FAILED_RESTORE_FORBIDDEN_BOUND_CLIENT',
      message: 'Pairing-issued session tokens cannot retry a failed restore — this requires a host-level (unbound) client, such as the primary token.',
    })
    return
  }
  if (!sessionId) {
    ctx.transport.send(ws, {
      type: 'retry_failed_restore_result',
      sessionId: '',
      ok: false,
      code: 'RETRY_FAILED_RESTORE_INVALID',
      message: 'retry_failed_restore requires a sessionId',
    })
    return
  }

  const result = await ctx.sessions.sessionManager.retryFailedRestore(sessionId, {
    isAuthorized: authorizedFor(ctx, client),
    allowAuto: allowsAutoAtAdmission(client, ctx.services.config),
  })

  if (result.ok) {
    // The retried session is live again, so it now belongs in session_list.
    // Nothing broadcasts that on its own — createSession does not emit a list
    // — so every sibling flow (create/destroy/rename) calls this explicitly and
    // so must this one, or other connected clients keep showing it as failed.
    ctx.transport.broadcastSessionList()
    log.info(`Retry of failed restore ${sessionId} succeeded`)
  }

  ctx.transport.send(ws, {
    // The id the manager actually restored, which is NOT always the one asked
    // for: createSession falls back to a random id when preserveId is malformed
    // or collides, so echoing the request would leave the client unable to find
    // the session it just recovered (Copilot, #7630 review). The same holds for
    // a retry whose provider start() rejected (#8861): the session is re-parked
    // under the id createSession used. Falls back to the requested id on the
    // other failure arms, where nothing was created.
    sessionId: typeof result.sessionId === 'string' && result.sessionId ? result.sessionId : sessionId,
    type: 'retry_failed_restore_result',
    ok: result.ok === true,
    ...(result.ok ? {} : { code: result.code, message: result.message }),
  })
}

/**
 * #8860 — read one page of a parked failed restore's preserved history.
 *
 * READ-ONLY and no new authority: the native-resume contract is untouched (this
 * resumes, rebuilds and creates nothing). It exists because a session parked
 * for a missing native locator can never be restored and the roster publishes
 * only a count.
 *
 * AUTHORITY: at least as strict as `list_failed_restores` — it REFUSES
 * pairing-bound clients, never redacts. The history is transcript content
 * (prompts, tool inputs, tool output) of a session the bound token is not
 * scoped to, which is strictly more sensitive than the roster's `cwd`. The gate
 * runs FIRST, before the sessionId is validated or any SessionManager lookup,
 * so the refusal cannot tell a real parked id from a fabricated one. The reply
 * is a degraded, schema-valid `failed_restore_history` (`ok: false, refused:
 * true, code`), not a `session_error`, so the caller never waits on a reply
 * that never comes.
 */
function handleGetFailedRestoreHistory(ws, client, msg, ctx) {
  const sessionId = typeof msg?.sessionId === 'string' ? msg.sessionId : ''
  if (isBoundClient(client)) {
    ctx.transport.send(ws, {
      type: 'failed_restore_history',
      sessionId,
      ok: false,
      refused: true,
      code: 'FAILED_RESTORE_HISTORY_FORBIDDEN_BOUND_CLIENT',
      message: "Pairing-issued session tokens cannot read a failed restore's history — this requires a host-level (unbound) client, such as the primary token.",
    })
    return
  }
  if (!sessionId) {
    ctx.transport.send(ws, {
      type: 'failed_restore_history',
      sessionId: '',
      ok: false,
      code: 'FAILED_RESTORE_HISTORY_INVALID',
      message: 'get_failed_restore_history requires a sessionId',
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  const result = typeof sm.getFailedRestoreHistory === 'function'
    ? sm.getFailedRestoreHistory(sessionId, { offset: msg.offset, limit: msg.limit })
    : { ok: false, code: 'FAILED_RESTORE_NOT_FOUND', message: `No failed-restore entry for session ${sessionId}` }
  ctx.transport.send(ws, { type: 'failed_restore_history', sessionId, ...result })
}

const ARCHIVE_FORBIDDEN_MESSAGE = 'Pairing-issued session tokens cannot read or delete archived sessions — this requires a host-level (unbound) client, such as the primary token.'
// Matches the protocol's archiveId bound (client.ts); the manager's own check
// (32 lowercase hex AND present in the index) is the real gate.
const ARCHIVE_ID_MAX_CHARS = 256
// JSON budget for the rows of one archived_sessions_list frame.
const ARCHIVE_LIST_MAX_BYTES = 512 * 1024

/**
 * Provider-neutral session archive — the roster of archived sessions.
 *
 * READ-ONLY. AUTHORITY: at least as strict as `get_failed_restore_history`: the
 * rows name sessions (cwd, provider, name) the bound token is not scoped to, so
 * pairing-bound clients are REFUSED, never redacted, with a degraded
 * schema-valid `archived_sessions_list` (`refused: true, code`) so the caller
 * never waits on a reply that never comes. The gate runs FIRST.
 */
function handleListArchivedSessions(ws, client, _msg, ctx) {
  if (isBoundClient(client)) {
    ctx.transport.send(ws, {
      type: 'archived_sessions_list',
      generatedAt: new Date().toISOString(),
      policy: { enabled: false, maxEntries: 0, maxAgeDays: 0, maxMegabytes: 0 },
      sessions: [],
      refused: true,
      code: 'ARCHIVED_SESSIONS_LIST_FORBIDDEN_BOUND_CLIENT',
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  const { policy, sessions } = typeof sm.listArchivedSessions === 'function'
    ? sm.listArchivedSessions()
    : { policy: { enabled: false, maxEntries: 0, maxAgeDays: 0, maxMegabytes: 0 }, sessions: [] }
  // The roster is ONE frame: send the newest rows that fit a byte budget (the
  // rows arrive newest-first) and say so when the rest were cut.
  const kept = []
  let bytes = 0
  let truncated = false
  for (const row of sessions) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1
    if (bytes + size > ARCHIVE_LIST_MAX_BYTES && kept.length > 0) { truncated = true; break }
    kept.push(row)
    bytes += size
  }
  ctx.transport.send(ws, {
    type: 'archived_sessions_list',
    generatedAt: new Date().toISOString(),
    policy,
    sessions: kept,
    ...(truncated ? { truncated: true } : {}),
  })
}

/**
 * Provider-neutral session archive — read one page of an archived session's
 * history. READ-ONLY. Refuses pairing-bound clients FIRST, before the archiveId
 * is validated or looked up (no existence oracle), with a degraded schema-valid
 * `archived_session_history` (`ok: false, refused: true, code`).
 */
async function handleGetArchivedSessionHistory(ws, client, msg, ctx) {
  const archiveId = typeof msg?.archiveId === 'string' ? msg.archiveId.slice(0, ARCHIVE_ID_MAX_CHARS) : ''
  if (isBoundClient(client)) {
    ctx.transport.send(ws, {
      type: 'archived_session_history',
      archiveId,
      ok: false,
      refused: true,
      code: 'ARCHIVED_SESSION_FORBIDDEN_BOUND_CLIENT',
      message: ARCHIVE_FORBIDDEN_MESSAGE,
    })
    return
  }
  if (!archiveId) {
    ctx.transport.send(ws, {
      type: 'archived_session_history',
      archiveId: '',
      ok: false,
      code: 'ARCHIVED_SESSION_INVALID',
      message: 'get_archived_session_history requires an archiveId',
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  const result = typeof sm.getArchivedSessionHistory === 'function'
    ? await sm.getArchivedSessionHistory(archiveId, { offset: msg.offset, limit: msg.limit })
    : { ok: false, code: 'ARCHIVED_SESSION_NOT_FOUND', message: 'No archived session with that id' }
  ctx.transport.send(ws, { type: 'archived_session_history', archiveId, ...result })
}

/**
 * Provider-neutral session archive — delete one archive record (`archiveId`) or
 * all of them (`all: true`). Removes only archive records: it touches no live
 * session and no failed restore. Refuses pairing-bound clients FIRST with a
 * degraded schema-valid `delete_archived_session_result`. Exactly one of
 * `archiveId` / `all: true` is required (the protocol schema enforces it; this
 * re-checks because the handler is the enforcement point for a message that
 * bypassed schema validation).
 */
function handleDeleteArchivedSession(ws, client, msg, ctx) {
  const archiveId = typeof msg?.archiveId === 'string' ? msg.archiveId.slice(0, ARCHIVE_ID_MAX_CHARS) : ''
  if (isBoundClient(client)) {
    ctx.transport.send(ws, {
      type: 'delete_archived_session_result',
      ok: false,
      deleted: 0,
      ...(archiveId ? { archiveId } : {}),
      refused: true,
      code: 'ARCHIVED_SESSION_FORBIDDEN_BOUND_CLIENT',
      message: ARCHIVE_FORBIDDEN_MESSAGE,
    })
    return
  }
  const all = msg?.all === true
  if ((archiveId !== '') === all) {
    ctx.transport.send(ws, {
      type: 'delete_archived_session_result',
      ok: false,
      deleted: 0,
      code: 'ARCHIVED_SESSION_INVALID',
      message: 'delete_archived_session requires exactly one of archiveId or all: true',
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  if (all) {
    const { deleted, failed } = typeof sm.deleteAllArchivedSessions === 'function'
      ? sm.deleteAllArchivedSessions()
      : { deleted: 0, failed: 0 }
    log.info(`Deleted ${deleted} archived session(s)${failed > 0 ? ` (${failed} could not be removed)` : ''}`)
    // A partial delete is NOT a success: some transcripts are still on disk, and
    // the reply says so (with the count that did go) rather than claiming ok.
    ctx.transport.send(ws, failed > 0
      ? {
          type: 'delete_archived_session_result',
          ok: false,
          deleted,
          code: 'ARCHIVED_SESSIONS_DELETE_PARTIAL',
          message: `Deleted ${deleted} archived session(s), but ${failed} could not be removed and are still on disk`,
        }
      : { type: 'delete_archived_session_result', ok: true, deleted })
    return
  }
  const outcome = typeof sm.deleteArchivedSession === 'function' ? sm.deleteArchivedSession(archiveId) : 'not_found'
  if (outcome === 'deleted') {
    log.info('Deleted an archived session')
    ctx.transport.send(ws, { type: 'delete_archived_session_result', ok: true, deleted: 1, archiveId })
    return
  }
  ctx.transport.send(ws, outcome === 'failed'
    ? {
        type: 'delete_archived_session_result',
        ok: false,
        deleted: 0,
        archiveId,
        code: 'ARCHIVED_SESSION_DELETE_FAILED',
        message: 'The archived session could not be removed and is still on disk',
      }
    : {
        type: 'delete_archived_session_result',
        ok: false,
        deleted: 0,
        archiveId,
        code: 'ARCHIVED_SESSION_NOT_FOUND',
        message: 'No archived session with that id',
      })
}

/**
 * #8866 — continue an archived session, because the user asked to: `mode:
 * 'native'` resumes the same conversation (the boot / retry recipe) and the
 * record leaves the archive; `mode: 'new_thread'` starts a NEW session in the
 * archived directory that carries the archived transcript with its first
 * message, and the record stays. Nothing restores unless this message arrives;
 * viewing an archived session stays read-only.
 *
 * AUTHORITY: the UNBOUND bar, the same as `retry_failed_restore` and the other
 * archive messages, and for the same reason: the caller supplies only an
 * archiveId and a mode, and every spawn input (provider, cwd, model, container
 * binding) comes from the record the daemon wrote itself. A bound client is
 * refused FIRST, before the archiveId is validated or looked up (no existence
 * oracle), with a degraded schema-valid `restore_archived_session_result`
 * (`refused: true`).
 */
async function handleRestoreArchivedSession(ws, client, msg, ctx) {
  const archiveId = typeof msg?.archiveId === 'string' ? msg.archiveId.slice(0, ARCHIVE_ID_MAX_CHARS) : ''
  const mode = msg?.mode === 'native' || msg?.mode === 'new_thread' ? msg.mode : undefined
  const reply = (body) => ctx.transport.send(ws, {
    type: 'restore_archived_session_result',
    archiveId,
    ...(mode ? { mode } : {}),
    ...body,
  })
  if (isBoundClient(client)) {
    reply({
      ok: false,
      refused: true,
      code: 'ARCHIVED_SESSION_FORBIDDEN_BOUND_CLIENT',
      message: 'Pairing-issued session tokens cannot restore archived sessions — this requires a host-level (unbound) client, such as the primary token.',
    })
    return
  }
  if (!archiveId || !mode) {
    reply({
      ok: false,
      code: 'ARCHIVED_SESSION_INVALID',
      message: 'restore_archived_session requires an archiveId and a mode of "native" or "new_thread"',
    })
    return
  }
  const sm = ctx.sessions.sessionManager
  const result = typeof sm.restoreArchivedSession === 'function'
    ? await sm.restoreArchivedSession(archiveId, mode, {
      isAuthorized: authorizedFor(ctx, client),
      allowAuto: allowsAutoAtAdmission(client, ctx.services.config),
    })
    : { ok: false, mode, code: 'ARCHIVED_SESSION_NOT_FOUND', message: 'No archived session with that id' }
  if (result.ok || result.sessionId) {
    // A live session (or a re-parked one) now exists that no client has been
    // told about: createSession does not announce itself.
    ctx.transport.broadcastSessionList()
  }
  log.info(`Restore of an archived session (${mode}) ${result.ok ? 'succeeded' : `refused (${result.code})`}`)
  const { mode: _mode, ...rest } = result
  reply(rest)
}

/**
 * Dashboard Settings → Session archive (#8869): replace the retention policy of
 * the running daemon and persist it to config. UNBOUND-ONLY, the same bar as
 * `delete_archived_session` (which can already delete every record): a
 * pairing-bound client is refused FIRST (before validation, so the refusal says nothing about
 * the policy) with a degraded schema-valid `session_archive_policy_result`.
 *
 * Order: validate (the config validator's rules; an over-max `maxEntries` is
 * rejected, not clamped; `purge` needs `enabled: false`) -> persist -> apply to
 * the running archive (retention re-runs) and the in-memory config -> optional
 * purge. A persist failure applies NOTHING. A partial purge is ok:false but the
 * policy change stood, so the reply still carries `policy`.
 */
function handleSetSessionArchivePolicy(ws, client, msg, ctx) {
  const requestId = typeof msg?.requestId === 'string' ? { requestId: msg.requestId } : {}
  const reply = (body) => ctx.transport.send(ws, { type: 'session_archive_policy_result', ...body, ...requestId })
  if (isBoundClient(client)) {
    reply({
      ok: false,
      refused: true,
      code: 'SESSION_ARCHIVE_POLICY_FORBIDDEN_BOUND_CLIENT',
      message: 'Pairing-issued session tokens cannot change the session archive policy — this requires a host-level (unbound) client, such as the primary token.',
    })
    return
  }
  const policy = {
    enabled: msg?.enabled,
    maxEntries: msg?.maxEntries,
    maxAgeDays: msg?.maxAgeDays,
    maxMegabytes: msg?.maxMegabytes,
  }
  const problem = validateSessionArchivePolicy(policy)
  if (problem) {
    reply({ ok: false, code: 'SESSION_ARCHIVE_POLICY_INVALID', message: problem.message })
    return
  }
  const purge = msg?.purge === true
  if (msg?.purge !== undefined && typeof msg.purge !== 'boolean') {
    reply({ ok: false, code: 'SESSION_ARCHIVE_POLICY_INVALID', message: 'purge: expected boolean' })
    return
  }
  if (purge && policy.enabled !== false) {
    reply({ ok: false, code: 'SESSION_ARCHIVE_POLICY_INVALID', message: 'purge: deleting all archives is only valid when archiving is turned off (enabled: false)' })
    return
  }
  try {
    writeSessionArchiveToConfig(policy)
  } catch (err) {
    log.error(`Failed to persist sessionArchive policy: ${getErrorMessage(err)}`)
    reply({ ok: false, code: 'SESSION_ARCHIVE_POLICY_PERSIST_FAILED', message: `Could not save the archive policy to config, so nothing was changed: ${getErrorMessage(err)}` })
    return
  }
  const sm = ctx.sessions.sessionManager
  const applied = (typeof sm.setArchiveRetentionPolicy === 'function' ? sm.setArchiveRetentionPolicy(policy) : null) || policy
  const config = ctx?.services?.config
  if (config && typeof config === 'object') {
    const existing = config.sessionArchive && typeof config.sessionArchive === 'object' && !Array.isArray(config.sessionArchive) ? config.sessionArchive : {}
    config.sessionArchive = { ...existing, ...policy }
  }
  log.info(`Session archive policy set by the primary client: enabled=${applied.enabled} maxEntries=${applied.maxEntries} maxAgeDays=${applied.maxAgeDays} maxMegabytes=${applied.maxMegabytes}${purge ? ' (purging existing archives)' : ''}`)
  if (!purge) {
    reply({ ok: true, policy: applied })
    return
  }
  const { deleted, failed } = typeof sm.deleteAllArchivedSessions === 'function'
    ? sm.deleteAllArchivedSessions()
    : { deleted: 0, failed: 0 }
  log.info(`Deleted ${deleted} archived session(s) while turning archiving off${failed > 0 ? ` (${failed} could not be removed)` : ''}`)
  if (failed > 0) {
    reply({
      ok: false,
      policy: applied,
      deleted,
      code: 'SESSION_ARCHIVE_PURGE_PARTIAL',
      message: `Archiving is turned off, but only ${deleted} archived session(s) were deleted; ${failed} could not be removed and are still on disk`,
    })
    return
  }
  reply({ ok: true, policy: applied, deleted })
}

export const sessionHandlers = {
  list_sessions: handleListSessions,
  switch_session: handleSwitchSession,
  create_session: handleCreateSession,
  destroy_session: handleDestroySession,
  rename_session: handleRenameSession,
  subscribe_sessions: handleSubscribeSessions,
  unsubscribe_sessions: handleUnsubscribeSessions,
  terminal_subscribe: handleTerminalSubscribe,
  terminal_unsubscribe: handleTerminalUnsubscribe,
  terminal_resize: handleTerminalResize,
  terminal_resync: handleTerminalResync,
  client_visible: handleClientVisible,
  claim_primary: handleClaimPrimary,
  list_failed_restores: handleListFailedRestores,
  retry_failed_restore: handleRetryFailedRestore,
  get_failed_restore_history: handleGetFailedRestoreHistory,
  list_archived_sessions: handleListArchivedSessions,
  get_archived_session_history: handleGetArchivedSessionHistory,
  delete_archived_session: handleDeleteArchivedSession,
  restore_archived_session: handleRestoreArchivedSession,
  set_session_archive_policy: handleSetSessionArchivePolicy,
}
