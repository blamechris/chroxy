/**
 * Model, permission mode, and provider settings handlers.
 *
 * Handles: set_model, set_permission_mode, permission_response,
 *          query_permission_audit, list_providers, set_permission_rules
 */
import { modelSwitchUnsupportedMessage } from '../model-command.js'
import { isSafeRegexSource } from '../utils/safe-regex.js'
import { getErrorMessage } from '../utils/error-message.js'
import { authorizedFor } from '../connection-authority.js'
import { isWellFormedThinkingLevel, resolveThinkingLevels, LEGACY_DEFAULT_THINKING_LEVEL } from '@chroxy/protocol'
import { buildThinkingLevelChanged } from '../thinking-level-wire.js'
import {
  ALLOWED_MODEL_IDS,
  toShortModelId,
  isClaudeProvider,
  getRosterModelRow,
  thinkingLevelLegacyFallbackApplies,
} from '../models.js'
import {
  ALLOWED_PERMISSION_MODE_IDS,
  resolveSession,
  resolveSessionOrError,
  requireSessionMethod,
  sendError,
  sendSessionError,
  buildSessionTokenMismatchPayload,
  isSessionViewer,
} from '../handler-utils.js'
import { listProviders, getProvider, resolveDaemonDefaultProvider } from '../providers.js'
import { broadcastProviderRuntimeInfo } from '../provider-runtime-info.js'
import { isProviderModelUnrestricted } from '../config.js'
import { getProviderPermissionModeSupport } from '../permission-mode-support.js'
import { createLogger, loggableValue, loggerForSession, sessionLogger } from '../logger.js'
import { isBoundClient } from '../environments/authority.js'
import { isPrincipalClient, refusePrincipalHandler, sendPrincipalRefusal } from '../principal-policy.js'
// Credential + skills handlers were split into sibling modules (audit P2-4);
// their maps are composed into settingsHandlers below.
import { credentialHandlers } from './credential-handlers.js'
import { skillsHandlers } from './skills-handlers.js'
import { folderTrustHandlers } from './folder-trust-handlers.js'
import { providerConnectHandlers } from './provider-connect-handlers.js'
import {
  PER_SESSION_SETTINGS,
  buildPerSessionSettingHandler,
} from '../per-session-settings.js'
import { createPermissionResolver, resolveOriginSessionId, buildLegacyResolvedBroadcast } from '../permission-resolver.js'
import { sanitizeToolInput, PULL_MAX_INPUT_CHARS } from '../redaction.js'
// #6605 — SINGLE source of truth for the rule-eligibility sets. These used to be
// a duplicate hard-coded copy here, which silently drifted from
// permission-manager's when codex's `apply_patch` (rule-eligible, like Write) and
// `shell` (never-auto-allow, like Bash) were added — so set_permission_rules
// validation and PermissionManager's enforcement could disagree. Import the
// exported sets so the two layers can never diverge again.
import { ELIGIBLE_TOOLS, NEVER_AUTO_ALLOW } from '../permission-manager.js'

const log = createLogger('ws')

/**
 * Sentinel: the provider opted OUT of static model validation entirely
 * (#5418 — ollama's `getAllowedModels()` returns null because valid models
 * are whatever the local daemon has pulled; a static list would reject
 * them all). Distinct from the legacy "no per-provider list" fallback,
 * which routes to the global Claude allowlist and would wrongly reject
 * every non-Claude id.
 */
const PROVIDER_MODELS_UNRESTRICTED = Symbol('provider-models-unrestricted')

/**
 * Resolve the allowed model IDs for a specific provider — #2946 / #5418.
 *
 * Providers opt in to per-provider validation by exposing a static
 * `getAllowedModels()` returning an array of accepted IDs. Providers that
 * don't have the method at all (docker-* wrappers and any pre-#2946
 * embedder-registered class) fall back to the dynamic global
 * `ALLOWED_MODEL_IDS`, which is fed by the Claude Agent SDK's supported-
 * models list and is the historical source of truth for Claude sessions.
 *
 * Tri-state return:
 *   - `string[]` — provider opted in; the array is authoritative.
 *   - `PROVIDER_MODELS_UNRESTRICTED` — the method exists and returned a
 *     non-array (#5418 ollama): accept any non-empty model id verbatim.
 *   - `null` — no method / unknown provider / method threw: use the
 *     global allowlist (conservative legacy behaviour).
 *
 * A provider may move between the first two states at RUNTIME. `codex`
 * (#7727) and the `anthropicCompatible` / `openaiCompatible` entries with
 * live discovery return an array once their catalog is in hand and a
 * non-array before that, so nothing here may cache the answer or assume a
 * provider is permanently restricted.
 *
 * NOTE for anyone adding a provider: an EMPTY array is not "unrestricted"
 * here. It is truthy, so it takes the allowlist branch below and
 * `[].includes(model)` rejects every id — a total lockout, and one that
 * `session-manager.js`'s copy of this gate does NOT reproduce (it guards on
 * `length > 0` and skips validation instead). A provider with nothing to
 * assert must return a NON-ARRAY, never `[]` (#7727).
 *
 * @param {string|undefined} providerName - Session's registered provider name
 * @returns {string[]|typeof PROVIDER_MODELS_UNRESTRICTED|null}
 */
function getProviderAllowedModels(providerName, config) {
  if (!providerName) return null
  // #6378: an operator can opt a static-allowlist provider into unrestricted
  // model validation via `config.providers.allowAnyModel` — treat it exactly
  // like ollama (#5418) so an unlisted-but-API-valid id passes through and the
  // upstream API validates, with no release. Checked before the class lookup so
  // it applies regardless of what getAllowedModels() returns.
  if (isProviderModelUnrestricted(config, providerName)) return PROVIDER_MODELS_UNRESTRICTED
  let ProviderClass
  try {
    ProviderClass = getProvider(providerName)
  } catch {
    // Unknown provider — can't validate, defer to global list.
    return null
  }
  if (typeof ProviderClass.getAllowedModels !== 'function') return null
  try {
    const list = ProviderClass.getAllowedModels()
    if (Array.isArray(list)) return list
    return PROVIDER_MODELS_UNRESTRICTED
  } catch {
    return null
  }
}

/**
 * The `set_model` decision, apart from its reply (#9912), so a `/model <id>`
 * typed into a session's chat takes exactly the path the picker does. Logs the
 * same lines `handleSetModel` always has.
 *
 * `model` is the requested id as sent (a string). On success, `model` in the
 * result is the id to hand `setModel()`: the provider roster's target for an
 * overlay short id (#9139), the trimmed id on an unrestricted provider (#5418),
 * the request unchanged otherwise. `entry` null is the legacy single-session
 * case: a globally allowed id succeeds and there is nothing to apply it to.
 * `config` is read only when `entry` is set; a caller with no entry passes none.
 *
 * @param {{ entry: object|null, model: string, config?: object, clientId: string, sessionId: string|null }} req
 * @returns {{ ok: true, model: string } | { ok: false, code: string, message: string }}
 */
export function resolveModelChangeRequest({ entry, model, config, clientId, sessionId }) {
  // #5731 (T1): reject set_model on a provider that can't switch models, mirroring
  // the permissionModeSwitch guard in handleSetPermissionMode below. Without this,
  // a provider whose setModel is a no-op (e.g. claude-tui, modelSwitch:false) still
  // updates BaseSession.model and broadcasts `model_changed` while the running
  // session keeps its original model — so every client (incl. the ungated mobile
  // picker) shows a switch that never happened.
  if (entry && entry.provider) {
    let ModelProviderClass
    try {
      ModelProviderClass = getProvider(entry.provider)
    } catch {
      // Unknown provider — allow through (fail open for forward-compat).
    }
    if (ModelProviderClass && ModelProviderClass.capabilities?.modelSwitch === false) {
      ;sessionLogger(sessionId).warn(`Rejected set_model on ${entry.provider} session ${sessionId} from ${clientId}: provider does not support modelSwitch`)
      return {
        ok: false,
        code: 'CAPABILITY_NOT_SUPPORTED',
        message: modelSwitchUnsupportedMessage(entry.provider),
      }
    }
  }

  // Per-provider allowlist: the global ALLOWED_MODEL_IDS is Claude-only, so
  // accepting any Claude model ID on a Gemini/Codex session and forwarding
  // it to setModel() would respawn the CLI with an unknown `-m` arg and
  // crash opaquely (see issue #2946). Consult the session's provider first.
  if (entry) {
    const providerAllowed = getProviderAllowedModels(entry.provider, config)
    if (providerAllowed === PROVIDER_MODELS_UNRESTRICTED) {
      // #5418: the provider validates nothing statically (ollama — any
      // locally pulled model id is valid; an unknown id surfaces as the
      // backend's own error on the next message). Pass the id through
      // verbatim after a minimal non-empty guard — without this branch the
      // null fell through to the global Claude allowlist, which rejected
      // every Ollama model and accepted Claude ids that 404 at the local
      // daemon.
      const trimmed = model.trim()
      if (trimmed.length === 0) {
        log.warn(`Rejected empty model id on ${entry.provider} session ${sessionId} from ${clientId}`)
        return { ok: false, code: 'INVALID_MODEL', message: `Invalid or unsupported model: ${model}` }
      }
      return { ok: true, model: trimmed }
    }
    if (providerAllowed) {
      // #9139: the picker offers a models.json overlay row under its short id
      // (`id`) while the allowlist holds TARGETS (`fullId`). Resolve an
      // off-list id through this provider's roster and accept it only when the
      // row's target is on the list; everything downstream (setModel, the
      // broadcast) then speaks the target, which is also what the endpoint
      // must receive — it would 404 an alias.
      let requested = model
      if (!providerAllowed.includes(requested)) {
        let row = null
        try {
          row = getRosterModelRow(entry.provider, requested)
        } catch (err) {
          // Roster unavailable: cannot resolve an alias, so refuse below —
          // but leave a trace (#9153) so a broken lookup is not silent.
          log.warn(`set_model roster lookup failed for provider '${entry.provider}' model ${loggableValue(model)}: ${loggableValue(String(err?.message || err))}`)
        }
        // The re-check below is what refuses a target that is off the list.
        if (row && typeof row.fullId === 'string') {
          requested = row.fullId
        }
      }
      if (!providerAllowed.includes(requested)) {
        // #4828: session-scoped — sessionId identifies the affected
        // session. Legacy single-session adapters may surface an empty
        // sessionId, so fall back to the module-level `log` rather than
        // throwing inside loggerForSession (matches the input-handlers
        // pattern from #4823).
        ;sessionLogger(sessionId).warn(`Rejected model ${loggableValue(model)} on ${entry.provider} session ${sessionId} from ${clientId}`)
        return {
          ok: false,
          code: 'MODEL_NOT_SUPPORTED_BY_PROVIDER',
          message: `Model '${model}' is not supported by the active provider '${entry.provider}'. Supported models: ${providerAllowed.join(', ')}`,
        }
      }
      return { ok: true, model: requested }
    }
    // Fall through to the legacy global allowlist when the provider hasn't
    // opted in (e.g. claude-sdk, claude-cli, docker-* inherit from it).
  }

  // #6201 (OCP) — the global ALLOWED_MODEL_IDS below is the Claude-only,
  // SDK-fed allowlist. A KNOWN non-Claude provider reaches this fallthrough
  // only when it declares no static getAllowedModels() (getProviderAllowedModels
  // returned null above); letting it through would silently validate its model
  // ids against Claude's allowlist — an open-for-extension gap a newly-added
  // provider could trip purely by existing. Reject such a provider with a clear
  // error instead. Claude-family providers (claudeFamily === true) and legacy
  // single-session (entry === null) fall through unchanged; an UNKNOWN provider
  // fails open, mirroring the modelSwitch capability guard above. No current
  // provider hits this branch — every shipped non-Claude provider has
  // getAllowedModels() (so it's handled above) and user-shell is modelSwitch:false
  // (rejected earlier) — so this is a pure forward-compat guard.
  if (entry && entry.provider) {
    let ResolvedProviderClass = null
    try {
      ResolvedProviderClass = getProvider(entry.provider)
    } catch {
      // Unknown provider — can't classify; fail open to the legacy behaviour.
    }
    if (ResolvedProviderClass && !isClaudeProvider(entry.provider, ResolvedProviderClass)) {
      ;sessionLogger(sessionId).warn(`Rejected set_model '${model}' on ${entry.provider} session ${sessionId} from ${clientId}: provider declares no model allowlist and is not Claude-family`)
      return {
        ok: false,
        code: 'MODEL_NOT_SUPPORTED_BY_PROVIDER',
        message: `The active provider '${entry.provider}' does not declare a model allowlist; cannot validate model '${model}'.`,
      }
    }
  }

  if (ALLOWED_MODEL_IDS.has(model)) return { ok: true, model }

  log.warn(`Rejected invalid model from ${clientId}: ${JSON.stringify(model)}`)
  return { ok: false, code: 'INVALID_MODEL', message: `Invalid or unsupported model: ${model}` }
}

function handleSetModel(ws, client, msg, ctx) {
  if (typeof msg.model !== 'string') {
    log.warn(`Rejected invalid model from ${client.id}: ${JSON.stringify(msg.model)}`)
    sendError(ws, msg?.requestId, 'INVALID_MODEL', `Invalid or unsupported model: ${msg.model}`, undefined, ctx)
    return
  }

  const modelSessionId = msg.sessionId || client.activeSessionId
  // The session resolution is this handler's gate: it returns null for a bound
  // client (an agent principal included) naming another session. With no entry,
  // nothing past it may read the host's services (the principal never table
  // checks that), so the config is read only for a resolved session, where the
  // decision below is the only reader of it.
  const entry = resolveSession(ctx, msg, client)
  const decision = resolveModelChangeRequest({
    entry,
    model: msg.model,
    config: entry ? ctx.services?.config : undefined,
    clientId: client.id,
    sessionId: modelSessionId,
  })
  if (!decision.ok) {
    sendError(ws, msg?.requestId, decision.code, decision.message, undefined, ctx)
    return
  }
  if (!entry) return
  const model = decision.model
  // #4828: session-scoped (single-session fallback).
  ;sessionLogger(modelSessionId).info(`Model change from ${client.id} on session ${modelSessionId}: ${model}`)
  // #5696: setModel() returns false when the session is busy (mid-turn) or
  // the model is unchanged (no-op). Mirror the permission-mode guard
  // (#3729) below — only broadcast model_changed when the change actually
  // landed, else clients show a model the session never switched to.
  if (!entry.session.setModel(model)) {
    ;sessionLogger(modelSessionId).warn(`set_model rejected (session busy or no-op): requested ${model}`)
    sendError(ws, msg?.requestId, 'MODEL_NOT_APPLIED', `Model change to '${model}' was not applied (session busy or already on that model).`, undefined, ctx)
    return
  }
  // Non-Claude providers use opaque model IDs (e.g. 'gemini-2.5-pro') —
  // broadcast them verbatim. toShortModelId() is a Claude-specific
  // alias collapse (claude-sonnet-4-6 → sonnet) and returns the input
  // unchanged for non-Claude IDs, so applying it uniformly is safe.
  ctx.transport.broadcastToSession(modelSessionId, { type: 'model_changed', model: toShortModelId(model) })
}

function handleSetPermissionMode(ws, client, msg, ctx) {
  if (
    typeof msg.mode === 'string' &&
    ALLOWED_PERMISSION_MODE_IDS.has(msg.mode)
  ) {
    const permModeSessionId = msg.sessionId || client.activeSessionId
    const entry = resolveSession(ctx, msg, client)
    if (entry) {
      // #2963 — capability gate: providers that don't support permission mode
      // (Gemini, Codex) must be rejected here rather than silently accepting
      // the change, which would let the UI show visual confirmation of a mode
      // that has no effect on the session.
      if (entry.provider) {
        let ProviderClass
        try {
          ProviderClass = getProvider(entry.provider)
        } catch {
          // Unknown provider — allow through (fail open for forward-compat).
        }
        if (ProviderClass && ProviderClass.capabilities?.permissionModeSwitch === false) {
          // #4828: session-scoped (single-session fallback).
          ;sessionLogger(permModeSessionId).warn(`Rejected set_permission_mode on ${entry.provider} session ${permModeSessionId} from ${client.id}: provider does not support permissionModeSwitch`)
          sendError(
            ws,
            msg?.requestId,
            'CAPABILITY_NOT_SUPPORTED',
            `The active provider '${entry.provider}' does not support permission mode switching.`,
            undefined,
            ctx,
          )
          return
        }
      }

      if (msg.mode === 'plan' && !entry.session.constructor.capabilities?.planMode) {
        if (msg.requestAck) {
          sendError(ws, msg.requestId, 'CAPABILITY_NOT_SUPPORTED', 'This provider does not support plan mode', undefined, ctx)
        } else {
          sendSessionError(ws, ctx, 'This provider does not support plan mode')
        }
        return
      }
      // #7825 — reject unsupported adapter/mode combinations before the Auto
      // config/confirmation flow. BaseSession repeats this guard for direct
      // callers; this wire gate supplies a precise error instead of a generic
      // post-setter no-op.
      const modeSupport = getProviderPermissionModeSupport(entry.session.constructor, msg.mode)
      if (!modeSupport.supported) {
        sendError(
          ws,
          msg?.requestId,
          'CAPABILITY_NOT_SUPPORTED',
          `The active provider '${entry.provider || 'unknown'}' cannot use '${msg.mode}' because its adapter cannot guarantee protected-path prompts reach Chroxy's permission floor.`,
          undefined,
          ctx,
        )
        return
      }
      // Auto permission mode is a broad privilege escalation in
      // the chroxy handler dispatch — ordinary tool calls auto-execute while
      // the protected-path floor still forces a real decision. The
      // 2026-04-11 audit (Adversary A5) flagged this as a step in
      // the kill chain: an authenticated attacker sends
      // `{mode:'auto', confirmed:true}` and trivially flips the
      // session to unrestricted execution. Pre-audit, the only
      // protection was a `confirmed:true` flag that a malicious
      // client can just send directly — it requires no actual
      // physical user confirmation.
      //
      // Two defense-in-depth gates close the attack:
      //
      // 1. Config opt-in: config.allowAutoPermissionMode must be
      //    explicitly set to true in the operator's config file.
      //    Default is false, so fresh installs reject auto mode
      //    entirely. The operator has to walk up to the dev machine
      //    and edit the config to enable it — out-of-band
      //    confirmation that no network-side flag can provide.
      //
      // 2. Bound-client rejection: clients that authenticated via a
      //    pairing-issued session token (client.boundSessionId set)
      //    are NEVER allowed to flip to auto mode, regardless of
      //    config. Pairing tokens are scoped to a specific session
      //    and should only be able to use existing permissions, not
      //    escalate. Only the primary API token can flip to auto.
      if (msg.mode === 'auto') {
        if (isBoundClient(client)) {
          // #4828: session-scoped to the bound session — that's the
          // session the rejection belongs to.
          sessionLogger(client.boundSessionId, 'ws').warn(`Client ${client.id} (bound to ${client.boundSessionId}) attempted to flip to auto permission mode — rejected`)
          sendError(ws, msg?.requestId, 'AUTO_MODE_FORBIDDEN_BOUND_CLIENT',
            'Pairing-issued session tokens cannot enable auto permission mode. Use the primary API token from a device with physical access to this machine.',
            undefined, ctx)
          return
        }
        if (ctx.services.config?.allowAutoPermissionMode !== true) {
          // #4828: session-scoped (single-session fallback).
          ;sessionLogger(permModeSessionId).warn(`Client ${client.id} attempted to flip to auto permission mode but allowAutoPermissionMode is not enabled in server config`)
          sendError(ws, msg?.requestId, 'AUTO_MODE_DISABLED_BY_CONFIG',
            'Auto permission mode is disabled on this server. To enable, set allowAutoPermissionMode:true in the server config file (requires local filesystem access). Default is disabled for security.',
            undefined, ctx)
          return
        }
      }
      if (msg.mode === 'auto' && !msg.confirmed) {
        // #4828: session-scoped (single-session fallback).
        ;sessionLogger(permModeSessionId).info(`Auto mode requested by ${client.id}, awaiting confirmation`)
        // #5609: on providers where the auto-switch is destructive (CLI —
        // _onPermissionModeChanged respawns the `claude -p` subprocess, the
        // #3729 panic-button) AND a turn is currently in flight, name the
        // consequence so the user isn't surprised by a dropped response. SDK
        // and TUI apply the switch in-place and keep the turn running, so they
        // keep the plain warning. The warning string is rendered verbatim by
        // the mobile app's confirm Alert (SettingsBar.tsx).
        const interruptsTurn = !!entry.session.constructor.capabilities?.interruptsTurnOnAutoSwitch
        const enforcementCopy = modeSupport.enforcement === 'chroxy'
          ? 'Protected paths and secret reads still require a Chroxy prompt.'
          : 'Protected-path and secret-read enforcement is not reported by this provider.'
        const warning = interruptsTurn && entry.session._isBusy
          ? `This session is mid-response. Switching to Auto will INTERRUPT the running turn and restart the session — the in-flight response will be dropped. Ordinary tools will then run without asking; ${enforcementCopy}`
          : `Auto mode runs ordinary tools without asking. ${enforcementCopy}`
        ctx.transport.send(ws, {
          type: 'confirm_permission_mode',
          mode: 'auto',
          warning,
        })
      } else {
        const previousMode = entry.session.permissionMode || 'unknown'
        // #4828: session-scoped (single-session fallback).
        const _pmLog = sessionLogger(permModeSessionId)
        if (msg.mode === 'auto') {
          _pmLog.info(`Auto permission mode CONFIRMED by ${client.id} at ${new Date().toISOString()} (was: ${previousMode})`)
        } else {
          _pmLog.info(`Permission mode change from ${client.id} on session ${permModeSessionId}: ${previousMode} → ${msg.mode} at ${new Date().toISOString()}`)
        }
        // BaseSession exposes the mode on the public `permissionMode` field.
        // The earlier `_permissionMode` read was a typo that always resolved
        // to `undefined`, so the audit log silently fell back to 'approve'
        // regardless of the real previous mode (Copilot review on PR #3730).
        // Reuse `previousMode` from above (line 203) — same source of truth.
        const previousNativeResume = entry.session.providerRuntimeCapabilities?.nativeResume
        entry.session.setPermissionMode(msg.mode)
        // Mid-turn changes and failed provider updates can leave the mode
        // unchanged. Use the post-call value to decide whether to broadcast.
        // Pre-fix the dashboard's optimistic update + this unconditional
        // broadcast both confirmed an "auto" switch that never landed,
        // leaving the user staring at fresh prompts in supposed bypass mode.
        const actualMode = entry.session.permissionMode
        if (actualMode !== msg.mode) {
          // #4828: session-scoped (single-session fallback).
          _pmLog.warn(`set_permission_mode did not apply: requested ${msg.mode}, still ${actualMode}`)
          sendError(ws, msg?.requestId, 'PERMISSION_MODE_NOT_APPLIED',
            `Permission mode change to '${msg.mode}' was not applied. Current mode: '${actualMode}'.`,
            undefined, ctx)
          return
        }
        // A confirmed choice replaces any saved mode that this session had
        // to downgrade at admission.
        if (entry.permissionModeFallback) entry.permissionModeFallback = null
        if (ctx.permissions.permissionAudit) {
          ctx.permissions.permissionAudit.logModeChange({
            clientId: client.id,
            sessionId: permModeSessionId,
            previousMode,
            newMode: msg.mode,
          })
        }
        try {
          ctx.sessions.sessionManager?.serializeState?.()
        } catch (err) {
          _pmLog.warn(`Failed to persist permission mode for ${permModeSessionId}: ${err?.message || err}`)
        }
        if (entry.session.providerRuntimeCapabilities?.nativeResume !== previousNativeResume) {
          broadcastProviderRuntimeInfo(ctx.transport.broadcastToSession, permModeSessionId, entry)
        }
        ctx.transport.broadcastToSession(permModeSessionId, { type: 'permission_mode_changed', mode: msg.mode })
        if (msg.requestAck && msg.requestId && permModeSessionId) {
          ctx.transport.send(ws, { type: 'session_action_ack', requestId: msg.requestId, sessionId: permModeSessionId })
        }
      }
    } else if (msg.requestAck) {
      sendError(ws, msg.requestId, 'SESSION_NOT_FOUND', 'Session is unavailable', undefined, ctx)
    }
  } else {
    log.warn(`Rejected invalid permission mode from ${client.id}: ${JSON.stringify(msg.mode)}`)
    sendError(ws, msg?.requestId, 'INVALID_PERMISSION_MODE', `Invalid permission mode: ${msg.mode}`, undefined, ctx)
  }
}

function handlePermissionResponse(ws, client, msg, ctx) {
  // Principal branch, FIRST: a principal may answer only through principalMaySee
  // (deny only, S15) and never reaches the dev-preview consent check or the host path.
  if (isPrincipalClient(client)) return refusePrincipalHandler(ws, client, msg, ctx, 'answer')
  const { requestId, decision } = msg
  if (!requestId || !decision) return
  if (ctx.services?.devPreview?.respondToConsent(client, msg)) return

  // #5373: the binding check + SDK-vs-legacy dispatch + audit are delegated to
  // the shared permission-resolver (also used by the HTTP handler in
  // ws-permissions.js), so the binding rule lives in ONE place. Two things stay
  // HERE because they have no HTTP analog / are transport-specific:
  //   - the WS-ONLY unbound-subscription guard (#4798, invariant G), which runs
  //     BEFORE the resolver, and
  //   - the elaborate binding-mismatch forensic log (#2832) + the per-transport
  //     error / permission_expired / permission_resolved messages.
  //
  // `mappedSessionId` is the raw mapping; `originSessionId` adds the WS-only
  // legacy `client.activeSessionId` fallback. That fallback is passed to the
  // resolver as `dispatchFallbackSessionId` (used ONLY to pick the dispatch
  // session, NEVER for the binding check — invariant B / the #2806 residual).
  // #6030: computed via resolveOriginSessionId (the SAME helper the resolver
  // uses), so the session this handler authorizes against is byte-identical to
  // the one the resolver dispatches to — closing the prior `||` (here) vs `??`
  // (resolver) split that disagreed on empty-string / 0-ish mapped ids.
  const mappedSessionId = ctx.permissions.permissionSessionMap.get(requestId)
  const originSessionId = resolveOriginSessionId(mappedSessionId, client.activeSessionId)

  // #4798 (audit P0 symmetry with #4788): for UNBOUND clients, require the
  // originSessionId to match the client's active or subscribed sessions before
  // routing the decision. Without this, an unbound dashboard tab could
  // approve/deny a permission for any session by replaying a known requestId —
  // arguably MORE dangerous than the question hijack vector (#4788) because
  // permission decisions gate file writes / shell exec. Routes through
  // isSessionViewer (#6030) — the SAME predicate _broadcastToSession uses to pick
  // recipients (ws-broadcaster.js _matchesSession) — so "who may answer == who
  // could receive" can never drift. Leaves the mapping intact so the legitimate
  // subscribed client can still respond. WS-ONLY by design: a primary HTTP caller
  // has full session authority (§3), so the HTTP path has no analog and must not
  // inherit this restriction.
  if (!isBoundClient(client) && originSessionId) {
    if (!isSessionViewer(client, originSessionId)) {
      sessionLogger(originSessionId).warn(`[permission-response-reject] unbound client ${client.id} attempted to respond to ${requestId} (originSessionId=${originSessionId}, activeSessionId=${client.activeSessionId ?? 'none'}, subscribed=false) — dropped`)
      // #7858: answer with the SAME correlated negative a never-registered id gets
      // (the caller's OWN active session, never the request's), so the caller sees
      // an outcome instead of waiting out a timeout, and cannot tell "exists in a
      // session I don't view" from "does not exist". The decision was NOT routed
      // and the mapping is untouched.
      ctx.transport.send(ws, {
        type: 'permission_expired',
        requestId,
        ...(typeof client.activeSessionId === 'string' && client.activeSessionId.length > 0 ? { sessionId: client.activeSessionId } : {}),
        message: 'This permission request has expired or was already handled',
      })
      return
    }
  }

  const resolver = createPermissionResolver({
    permissionSessionMap: ctx.permissions.permissionSessionMap,
    pendingPermissions: ctx.permissions.pendingPermissions,
    getSessionManager: () => ctx.sessions.sessionManager,
    resolveLegacyPermission: (rid, dec) => ctx.permissions.permissions.resolvePermission(rid, dec),
    getPermissionAudit: () => ctx.permissions.permissionAudit,
    // #5704: route the map delete through the WsServer teardown so resolving a
    // permission over WS also drops its permission-induced subscription refcount.
    onRouteTeardown: ctx.permissions.unregisterPermissionRoute,
  })
  const result = resolver.resolve(requestId, decision, client.boundSessionId, {
    clientId: client.id,
    dispatchFallbackSessionId: client.activeSessionId,
    // #6543 (feature B): the operator's per-hunk edits for an approve. The server
    // whitelists which fields may be substituted (permission-manager.js
    // mergeEditedInput) — a client can narrow the content but not redirect the
    // path. Only present when the client reviewed + edited the proposed write.
    editedInput: msg.editedInput,
    // #6773: the operator's free-text deny reason. Used only on a `deny` — the
    // server bounds + redacts it (permission-manager.js buildDenyMessage) and
    // feeds it back to the agent as the denial message instead of 'User denied'.
    reason: msg.reason,
    // #8517: the "Allow for Session" label. The resolver keeps it only beside an
    // `allow`; it grants nothing (the session rule is the client's separate
    // set_permission_rules) and only names the allow in the broadcast and journal.
    scope: msg.scope,
  })

  if (result.kind === 'binding_mismatch') {
    // Correlate with the [session-binding-create] log at the same requestId to
    // recover the original creating client's bound session + createdAt (#2832).
    const permData = (mappedSessionId && ctx.sessions.sessionManager)
      ? ctx.sessions.sessionManager.getSession(mappedSessionId)?.session?._lastPermissionData?.get(requestId)
      : ctx.permissions.pendingPermissions?.get(requestId)?.data
    const createdAt = permData?.createdAt ?? null
    const ageMs = createdAt ? Date.now() - createdAt : null
    const clientConnectedAt = client.authTime ?? null
    const likelyPostReconnect = Boolean(
      (ageMs !== null && ageMs > 30_000) ||
      (createdAt && clientConnectedAt && clientConnectedAt > createdAt)
    )
    // #4828: session-scoped to the bound session — the reject belongs to the
    // OWNER of `boundSessionId`, not the mismatched mapped session.
    sessionLogger(result.boundSessionId, 'ws').warn(`[session-binding-reject] permission_response rejected ${JSON.stringify({
      requestId,
      decision,
      clientId: client.id,
      activeSessionId: client.activeSessionId ?? null,
      boundSessionId: client.boundSessionId ?? null,
      mappedSessionId: mappedSessionId ?? null,
      requestCreatedAt: createdAt,
      clientConnectedAt,
      requestAgeMs: ageMs,
      likelyPostReconnect,
    })}`)
    // The resolver does NOT consume the map entry on a mismatch — the
    // legitimate client can still respond. Issue #2912: payload shape matches
    // every other SESSION_TOKEN_MISMATCH emit site.
    ctx.transport.send(ws, {
      type: 'error',
      requestId: requestId ?? null,
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: result.boundSessionId,
        message: 'Not authorized to respond to this permission request',
      }),
    })
    return
  }

  if (result.kind === 'edit_refused') {
    // #8446: the resolver denied the request (fail closed: nothing was written) and
    // the answering client is told why. The other clients learn of the denial from
    // the unified pipeline's permission_resolved.
    sendError(ws, requestId, 'PERMISSION_EDIT_REFUSED', result.message, undefined, ctx)
    return
  }

  if (result.kind === 'expired' || result.kind === 'not_found') {
    // #7096: OMIT sessionId when it is not a real id. `originSessionId` resolves to
    // `client.activeSessionId`, which defaults to null (ws-server.js), so the
    // expired/not_found branch could stamp null — and the wire field is
    // `z.string().optional()`, where undefined is legal and null is not. This is the
    // SECOND producer of this frame; the normalizer's mapping is the other.
    ctx.transport.send(ws, {
      type: 'permission_expired',
      requestId,
      ...(typeof originSessionId === 'string' && originSessionId.length > 0 ? { sessionId: originSessionId } : {}),
      message: 'This permission request has expired or was already handled',
    })
    return
  }

  // result.kind === 'resolved' — the resolver dispatched (sdk|legacy) + audited.
  // #3048: SDK-session broadcasts go through the unified pipeline
  // (PermissionManager → SdkSession → SessionManager → EventNormalizer →
  // broadcast). Only a legacy (non-SDK) dispatch keeps an inline broadcast, and
  // whether the frame may NAME a session is decided by `result.mapped` (the
  // request's own mapping), never by `result.sessionId`: for an UNMAPPED prompt
  // the resolver fills `sessionId` from `client.activeSessionId` (dispatch
  // fallback), so keying on it dropped the frame whenever the answering client had
  // an active session (#8359). Mirrors POST /permission-response (ws-permissions.js).
  // #7858: the legacy announcement is built once in permission-resolver.js and
  // shared with POST /permission-response. Mapped (#7976): a hook-routed prompt
  // (claude-tui / claude-cli / claude-channel) has NO PermissionManager, so
  // nothing else announces its resolution — without this every other client keeps
  // a stale card and agent-control reports `uncertain`. Unmapped (#6590): echoed to
  // the resolver too, which needs it to prune `permissionInputs[requestId]`
  // (#6559); re-applying it is inert. The resolver's own frame is therefore the
  // success confirmation for BOTH, correlated by requestId + decision.
  const effectiveDecision = result.decision ?? decision
  const legacyBroadcast = buildLegacyResolvedBroadcast(result, requestId, effectiveDecision)
  if (legacyBroadcast) ctx.transport.broadcast(legacyBroadcast.frame, legacyBroadcast.filter)

  // #6771 — an `allowAlways` that resolved on an in-process session just
  // persisted a durable project rule (permission-manager.js). Broadcast the
  // updated rule sets so every client's rules surface (mobile SessionRules,
  // etc.) reflects the new standing grant without a reconnect. The manager
  // updated its in-memory persistent set synchronously during respondToPermission,
  // so getPersistentPermissionRules() already includes it.
  //
  // #8398: gated on `via === 'sdk'`, as POST /permission-response is. A legacy
  // dispatch (an unmapped HTTP-held prompt, or a hook-routed one) has no
  // PermissionManager or rule store behind it, so an `allowAlways` there persists
  // nothing and the rules did not change. For an UNMAPPED prompt `result.sessionId`
  // is also only the answerer's dispatch fallback (#8359), so the frame would be a
  // wasted refresh of an unrelated session's unchanged rules.
  if (effectiveDecision === 'allowAlways' && result.via === 'sdk' && result.sessionId) {
    const rulesEntry = ctx.sessions.sessionManager?.getSession?.(result.sessionId)
    const rulesSession = rulesEntry?.session
    if (rulesSession && typeof rulesSession.getPersistentPermissionRules === 'function') {
      ctx.transport.broadcastToSession(result.sessionId, {
        type: 'permission_rules_updated',
        sessionId: result.sessionId,
        rules: typeof rulesSession.getPermissionRules === 'function' ? rulesSession.getPermissionRules() : [],
        persistentRules: rulesSession.getPersistentPermissionRules(),
      })
    }
  }
}

function handleQueryPermissionAudit(ws, client, msg, ctx) {
  // #6837 — same authority principle as the adjacent handleGetPermissionInput: a
  // pairing-bound (share-a-session) token is scoped to ITS OWN session. Without
  // this gate a bound client could read another session's decision history, or
  // omit sessionId entirely and pull the GLOBAL cross-session audit log. Bound
  // clients must name their own boundSessionId explicitly; the global query is
  // host-authority (unbound / primary token) only.
  if (isBoundClient(client) && msg.sessionId !== client.boundSessionId) {
    sessionLogger(client.boundSessionId, 'ws').warn(`Client ${client.id} (bound to ${client.boundSessionId}) attempted to query permission audit for ${msg.sessionId || 'ALL sessions'} — rejected`)
    sendError(ws, msg?.requestId, 'PERMISSION_AUDIT_FORBIDDEN_BOUND_CLIENT',
      "Pairing-issued session tokens can only query their own session's permission audit.",
      undefined, ctx)
    return
  }

  if (ctx.permissions.permissionAudit) {
    const entries = ctx.permissions.permissionAudit.query({
      sessionId: msg.sessionId,
      type: msg.auditType,
      since: msg.since,
      limit: msg.limit,
    })
    ctx.transport.send(ws, { type: 'permission_audit_result', entries })
  } else {
    ctx.transport.send(ws, { type: 'permission_audit_result', entries: [] })
  }
}

function handleListProviders(ws, client, msg, ctx) {
  ctx.transport.send(ws, {
    type: 'provider_list',
    providers: listProviders({ agentConnections: ctx.services?.config?.agentConnections }),
    // #8151 (C3) — this daemon's own resolved default (CLI > env > config file
    // > DEFAULT_PROVIDER), so a client can override its baked-in
    // DEFAULT_PROVIDER fallback with what actually works here —
    // e.g. the Docker image's ENV CHROXY_PROVIDER=claude-sdk.
    defaultProvider: resolveDaemonDefaultProvider(ctx.services?.config),
  })
}

/**
 * #7730 — the AUTHORITATIVE per-model thinking-level gate.
 *
 * This replaces `VALID_THINKING_LEVELS`, a Set of the three Claude levels and
 * one of six frozen copies of a vocabulary that was only ever true of the
 * Claude family. Codex advertises `supportedReasoningEfforts` PER MODEL (the
 * values differ per model and move with releases), so the question "is this a
 * real level?" has no repo-wide answer — only "is this level offered by the
 * model THIS session is running?", and this handler is the layer that can see
 * both the session and its provider.
 *
 * #7784 — THE ROSTER AND THE PICKER NOW READ THE SAME ROW.
 *
 * The row comes from `getRosterModelRow(provider, modelId)`, which is the
 * roster `available_models` carried to this client — `getRegistryForProvider`'s
 * rows, matched on `fullId || id` exactly as the dashboard's picker matches
 * them. It used to come from `ProviderClass.getModelMetadata(id)`, a SECOND
 * source with its own refresh timing, and the two provably disagreed: after a
 * codex `model/list` that answers with zero rows the catalog records the empty
 * answer while nothing is broadcast for it, so the registry keeps serving the
 * previously discovered rows — levels and all — while `getModelMetadata` for
 * those same ids returns null. The picker offered the stale row's efforts and
 * this gate refused every one of them.
 *
 * A row with no `reasoningLevels` at all — every Claude provider today — falls
 * back to `LEGACY_THINKING_LEVELS`, so claude-sdk keeps accepting the Claude
 * triple and mapping it to `maxThinkingTokens`. That fallback is the CLAUDE
 * family's roster and nobody else's, so whether it applies is asked through
 * `thinkingLevelLegacyFallbackApplies` — the same derivation `listProviders()`
 * ships to clients as the `thinkingLevelLegacyFallback` capability, so the
 * picker narrows with this gate instead of against it. On a provider where it
 * does not apply the answer is an EMPTY roster (`source: 'none'`) and the caller
 * refuses every level: handing a cannot-check the Claude three would let
 * `default` (offered by NO codex model, and the picker's first option) ride out
 * on `turn/start.effort` as if a model had advertised it — "could not check"
 * reading as "nothing to check", cause #2 in docs/false-safety-guards.md. The
 * reachability is not hypothetical: `CodexSession.getFallbackModels` seeds the
 * registry from `CODEX_MODEL_METADATA`, whose six rows carry no
 * `reasoningLevels` at all, and `_refreshModelCatalog()` is skipped permanently
 * when the binary reports `supportsModelList === false`.
 *
 * `claudeFamily` prefers the registry class and falls back to the live
 * session's own constructor, so a session whose `entry.provider` is missing or
 * unregistered is still classified by the class that is actually running
 * (`isClaudeProvider` treats a passed class's `static claudeFamily` as
 * authoritative).
 *
 * EXPORTED for the parity guard (`tests/thinking-level-roster-parity.test.js`),
 * which drives one roster row through this function and through the picker's
 * own `thinkingLevelOptions` and compares the two sets in both directions.
 *
 * @returns {{levels: string[], defaultLevel: string, source: 'model'|'legacy'|'none', modelId: string|null, claudeFamily: boolean}}
 */
export function resolveSessionThinkingLevels(entry) {
  const session = entry?.session
  // Same precedence as ws-history's `model_changed` replay and session-manager's
  // session_info render: the operator's explicit override first, then the model
  // the provider actually booted. Keeping the three in step is what stops the
  // gate from validating against a model the session is not running.
  const modelId = (typeof session?.model === 'string' && session.model.length > 0)
    ? session.model
    : ((typeof session?.bootedModel === 'string' && session.bootedModel.length > 0) ? session.bootedModel : null)

  const providerName = (typeof entry?.provider === 'string' && entry.provider.length > 0) ? entry.provider : null

  let ProviderClass = null
  if (providerName) {
    // TWO lookups, TWO try blocks, because they fail for different reasons and
    // only one of them says anything about which FAMILY the session belongs to.
    try {
      ProviderClass = getProvider(providerName) || null
    } catch (err) {
      // The provider NAME did not resolve to a class. A cannot-check, and it is
      // LOGGED rather than swallowed: without this line a deployment whose
      // registry lookup is permanently broken is indistinguishable in every log
      // from one that is working (docs/false-safety-guards.md #2).
      log.warn(`Thinking-level provider lookup failed for provider '${providerName}': ${err?.message || err}`)
      ProviderClass = null
    }
  }

  // Preferred for BOTH questions below: the class the registry resolved, else
  // the class actually running. `isClaudeProvider` treats a passed class as
  // authoritative, so a session whose entry lost its provider string is still
  // classified by what it is.
  const resolvedClass = ProviderClass || entry?.session?.constructor || null

  let row = null
  try {
    row = getRosterModelRow(providerName, modelId)
  } catch (err) {
    // The ROSTER is unavailable — and that is all. `ProviderClass` stays set on
    // purpose: it really resolved, and isClaudeProvider treats a passed class as
    // authoritative, so nulling it here would downgrade a Claude session to its
    // live constructor and then to the name map because of a failure one call
    // LATER. The roster falls back (row null); the FAMILY does not have to.
    // Reachable because building a provider registry runs provider-class code
    // (`getFallbackModels()`), which a throwing implementation turns into a
    // cannot-check here.
    log.warn(`Thinking-level roster lookup failed for provider '${providerName || 'none'}' model '${modelId}': ${err?.message || err}`)
    row = null
  }

  // ONE question, asked once, through the derivation `listProviders()` also
  // ships: "does the legacy triple stand in for a row that advertised nothing
  // on this provider?" It is the Claude-family test, which is why the returned
  // `claudeFamily` is the same value rather than a second call — two spellings
  // of one fact are free to disagree, and this one is load-bearing on both
  // sides of the wire.
  const legacyFallback = thinkingLevelLegacyFallbackApplies(providerName, resolvedClass)
  return {
    ...resolveThinkingLevels(row, { legacyFallback }),
    modelId,
    claudeFamily: legacyFallback,
  }
}

/**
 * A provider's setter may reject with anything: null, undefined or a bare
 * string. `err.message` on the first two would throw INSIDE the catch block and
 * the client would never get its THINKING_LEVEL_NOT_APPLIED (#7786 review).
 */
function thrownMessage(err) {
  return getErrorMessage(err, typeof err === 'string' && err.length > 0 ? err : 'unknown error')
}

async function handleSetThinkingLevel(ws, client, msg, ctx) {
  // #5731 T9: every rejection path echoes the client's requestId with a single
  // THINKING_LEVEL_NOT_APPLIED code so the dashboard rolls back its optimistic
  // dropdown update (mirrors set_model's MODEL_NOT_APPLIED and
  // set_permission_mode's PERMISSION_MODE_NOT_APPLIED). The capability check is
  // inlined (rather than routed through requireSessionMethod) so the
  // unsupported-provider rejection carries the requestId + code too — otherwise
  // a no-op on a provider without thinking-level control would leave the
  // dropdown stuck on a level the session never entered. requestId is optional
  // (older clients omit it); sendError tolerates null.
  const requestId = msg?.requestId
  // #7786 — an explicit `level: null` is the wire spelling of "clear the
  // override" (back to the provider/model default). Exactly null: an absent key,
  // '' and whitespace stay malformed and are refused by the form check below, so
  // a client that merely forgot the field cannot un-pin a level by accident.
  const clearing = msg.level === null
  const level = typeof msg.level === 'string' ? msg.level.trim() : ''
  // #7730 — two questions, asked separately and in this order.
  //
  // FORM first, because it needs no session: the level is about to become a
  // JSON-RPC param on a subprocess, so charset and length are checked with the
  // same predicate the wire schema uses (1-32 chars of [A-Za-z0-9_-] — this is
  // what refuses `../../etc` and a 200-char string). This says nothing about
  // which levels exist; a syntactic guard that also carried the roster is what
  // the six-site problem was made of.
  if (!clearing && !isWellFormedThinkingLevel(level)) {
    sendError(ws, requestId, 'THINKING_LEVEL_NOT_APPLIED', `Invalid thinking level: ${level}`, undefined, ctx)
    return
  }

  const sessionId = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    sendError(ws, requestId, 'THINKING_LEVEL_NOT_APPLIED', 'No active session', undefined, ctx)
    return
  }

  if (!entry.session || typeof entry.session.setThinkingLevel !== 'function') {
    sendError(ws, requestId, 'THINKING_LEVEL_NOT_APPLIED', 'This provider does not support thinking level control', undefined, ctx)
    return
  }

  // A CLEAR names no level, so there is nothing to check against a roster — and
  // it must work when the roster is empty (a pre-catalog codex session refuses
  // every SET, yet an override recorded earlier still has to be undoable).
  // Everything after this point is about validating a level being SET.
  if (clearing) {
    const previousLevel = entry.session.thinkingLevel || LEGACY_DEFAULT_THINKING_LEVEL
    try {
      await entry.session.setThinkingLevel(null)
      const described = typeof entry.session.describeThinkingLevel === 'function' ? entry.session.describeThinkingLevel() : null
      ;sessionLogger(sessionId).info(`Thinking level cleared by ${client.id} on session ${sessionId}: ${previousLevel} → provider default${described ? ` (${described})` : ''}`)
      ctx.transport.broadcastToSession(sessionId, buildThinkingLevelChanged(entry.session) ?? { type: 'thinking_level_changed', level: LEGACY_DEFAULT_THINKING_LEVEL })
    } catch (err) {
      sendError(ws, requestId, 'THINKING_LEVEL_NOT_APPLIED', `Failed to clear thinking level: ${thrownMessage(err)}`, undefined, ctx)
    }
    return
  }

  // MEMBERSHIP second, and only here — this is the first point that knows both
  // the session and the model it is running, which is the only scope in which
  // the question has an answer (see resolveSessionThinkingLevels above).
  const offered = resolveSessionThinkingLevels(entry)
  // NO ROSTER AT ALL is its own rejection, before membership, and it carries a
  // different message: "this model has advertised nothing" is not "you picked
  // the wrong level", and an empty `Supported levels:` list reads as a bug.
  //
  // `source: 'none'` is reached only when the row advertised nothing AND this
  // provider has no legacy fallback (#7784) — the pre-catalog codex state. The
  // Claude path never reaches it (the fallback applies, so source is 'legacy'
  // with the triple), and a codex row that DID advertise levels has source
  // 'model'. Since #7784 the picker resolves from the SAME fact, so it offers
  // nothing here rather than offering three levels this branch refuses; the
  // branch stays because a client can send any level it likes, and an older
  // client still offers the triple.
  if (offered.levels.length === 0) {
    ;sessionLogger(sessionId).warn(`Rejected thinking level '${level}' on ${entry.provider || 'unknown-provider'} session ${sessionId} from ${client.id}: model ${offered.modelId || 'unknown'} has advertised no reasoning levels, and the legacy roster is Claude-only (source=${offered.source})`)
    sendError(
      ws,
      requestId,
      'THINKING_LEVEL_NOT_APPLIED',
      `Model '${offered.modelId || 'unknown'}' has not advertised its reasoning levels yet, so no level can be applied on ${entry.provider || 'this provider'}.`,
      undefined,
      ctx,
    )
    return
  }
  if (!offered.levels.includes(level)) {
    ;sessionLogger(sessionId).warn(`Rejected thinking level '${level}' on ${entry.provider || 'unknown-provider'} session ${sessionId} from ${client.id}: model ${offered.modelId || 'unknown'} offers ${offered.levels.join(', ')} (${offered.source})`)
    sendError(
      ws,
      requestId,
      'THINKING_LEVEL_NOT_APPLIED',
      `Thinking level '${level}' is not offered by model '${offered.modelId || 'unknown'}'. Supported levels: ${offered.levels.join(', ')}`,
      undefined,
      ctx,
    )
    return
  }

  const previousLevel = entry.session.thinkingLevel || LEGACY_DEFAULT_THINKING_LEVEL
  try {
    await entry.session.setThinkingLevel(level)
    // #8700: the line an operator checks before a send. A provider that can say
    // what it will run (SdkSession) appends its model/requested/effective summary.
    const described = typeof entry.session.describeThinkingLevel === 'function' ? entry.session.describeThinkingLevel() : null
    ;sessionLogger(sessionId).info(`Thinking level change from ${client.id} on session ${sessionId}: ${previousLevel} → ${level}${described ? ` (${described})` : ''}`)
    ctx.transport.broadcastToSession(sessionId, buildThinkingLevelChanged(entry.session) ?? { type: 'thinking_level_changed', level })
  } catch (err) {
    sendError(ws, requestId, 'THINKING_LEVEL_NOT_APPLIED', `Failed to set thinking level: ${thrownMessage(err)}`, undefined, ctx)
  }
}

/**
 * #3639 — set the per-session promptEvaluatorSkipPattern. Mirrors the
 * #3185 toggle handler: strict-typed payload validation, idempotent on
 * unchanged input, broadcast on actual change, immediate persist (rather
 * than the debounced schedulePersist) because pattern updates are operator
 * actions and the synchronous flush prevents a crash inside the debounce
 * window from silently losing the change.
 *
 * Empty string and `null` both clear the override — at that point
 * `shouldSkipEvaluatorAsync` falls through to the server-wide
 * `config.promptEvaluatorSkipPattern` (#3187) and the default skip rules.
 *
 * Validation: BaseSession.setPromptEvaluatorSkipPattern returns false for
 * invalid regex sources. We surface that as a session_error with a clear
 * message so the operator sees what was wrong instead of the change
 * silently being dropped.
 */
function handleSetPromptEvaluatorSkipPattern(ws, client, msg, ctx) {
  // Accept string or null. Anything else is a malformed payload.
  if (msg.value !== null && typeof msg.value !== 'string') {
    sendSessionError(ws, ctx, 'set_prompt_evaluator_skip_pattern requires a string `value` (or null/empty to clear)')
    return
  }

  const sessionId = msg.sessionId || client.activeSessionId
  const entry = resolveSessionOrError(ws, ctx, msg, client)
  if (!entry) return

  if (!requireSessionMethod(ws, ctx, entry, 'setPromptEvaluatorSkipPattern', 'This provider does not support promptEvaluatorSkipPattern')) {
    // Defensive — mirrors the parallel path in handleSetPromptEvaluator.
    return
  }

  // Pre-validate non-empty strings here so we can distinguish a valid no-op
  // (setter returns false because value matches current) from a rejected
  // malformed regex (setter also returns false). Without this distinction
  // the operator gets no feedback when their pattern is broken.
  if (typeof msg.value === 'string' && msg.value.length > 0) {
    try {
      // eslint-disable-next-line no-new -- constructed only to validate the pattern: the constructor throws on a malformed one
      new RegExp(msg.value, 'i')
    } catch (err) {
      sendSessionError(ws, ctx, `Invalid pattern: ${err.message || 'malformed regex'}`)
      return
    }
    if (!isSafeRegexSource(msg.value)) {
      sendSessionError(ws, ctx, 'Pattern not accepted: over 200 characters, uses a backreference, or repeats a group that begins with an unbounded repeat (such as `(a+)+`)')
      return
    }
  }

  const changed = entry.session.setPromptEvaluatorSkipPattern(msg.value)
  if (!changed) {
    // No-op (value already matches current) — no broadcast, no persist.
    return
  }

  // The setter normalises empty string → null. Surface the stored value
  // (not the raw payload) so subscribed clients see a stable shape.
  const storedValue = entry.session.promptEvaluatorSkipPattern
  ctx.transport.broadcastToSession(sessionId, {
    type: 'prompt_evaluator_skip_pattern_changed',
    sessionId,
    value: storedValue,
  })

  // Immediate persist — same justification as handleSetPromptEvaluator:
  // pattern updates are rare operator actions and the sync flush avoids
  // losing the change to a crash inside the debounce window.
  try {
    ctx.sessions.sessionManager?.serializeState?.()
  } catch (err) {
    // #4828: session-scoped.
    loggerForSession('ws', sessionId).warn(`Failed to persist promptEvaluatorSkipPattern for ${sessionId}: ${err?.message || err}`)
  }
}

function handleSetPermissionRules(ws, client, msg, ctx) {
  // Independent principal gate: permission rules are never delegated to an
  // agent principal, whatever its binding.
  if (isPrincipalClient(client)) {
    sendPrincipalRefusal(ws, client, msg, ctx, 'handler')
    return
  }
  // Bound (pairing-issued) session tokens are scoped to USE existing
  // permissions, never to escalate — the same principle that blocks them from
  // flipping to auto mode in handleSetPermissionMode. Permission rules can
  // auto-allow execution-capable tools (Write, Edit, …), so letting a bound
  // (share-a-session) client set them is exactly that escalation. The gate is
  // host-authority = an UNBOUND client (no boundSessionId — the primary token,
  // or an unbound linking-mode pairing token), mirroring rejectCredentialWriteIfBound.
  if (isBoundClient(client)) {
    sessionLogger(client.boundSessionId, 'ws').warn(`Client ${client.id} (bound to ${client.boundSessionId}) attempted to set permission rules — rejected`)
    sendError(ws, msg?.requestId, 'PERMISSION_RULES_FORBIDDEN_BOUND_CLIENT',
      'Pairing-issued session tokens cannot modify permission rules. Use the primary API token from a device with physical access to this machine.',
      undefined, ctx)
    return
  }

  const rules = msg.rules

  // Validate: must be an array
  if (!Array.isArray(rules)) {
    log.warn(`Rejected invalid permission rules from ${client.id}: not an array`)
    sendSessionError(ws, ctx, 'rules must be an array')
    return
  }

  // Validate each rule shape and eligibility
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]
    if (!rule || typeof rule !== 'object') {
      sendSessionError(ws, ctx, `rules[${i}]: not an object`)
      return
    }
    if (typeof rule.tool !== 'string' || !rule.tool.trim()) {
      sendSessionError(ws, ctx, `rules[${i}]: missing tool name`)
      return
    }
    if (rule.decision !== 'allow' && rule.decision !== 'deny') {
      sendSessionError(ws, ctx, `rules[${i}]: decision must be 'allow' or 'deny'`)
      return
    }
    if (NEVER_AUTO_ALLOW.has(rule.tool)) {
      sendSessionError(ws, ctx, `rules[${i}]: tool '${rule.tool}' cannot be auto-allowed`)
      return
    }
    if (!ELIGIBLE_TOOLS.has(rule.tool)) {
      sendSessionError(ws, ctx, `rules[${i}]: tool '${rule.tool}' is not eligible for permission rules`)
      return
    }
    // #6803 — optional path/glob scope: a non-empty string when present.
    if (rule.path !== undefined && (typeof rule.path !== 'string' || !rule.path.trim())) {
      sendSessionError(ws, ctx, `rules[${i}]: path scope must be a non-empty string`)
      return
    }
  }

  // #6771 — optional durable (project-scoped) rule set. When present, it FULLY
  // REPLACES the persisted rules for this session's project cwd — the client
  // "manage / remove persistent rule" path (send the reduced list to drop one).
  // Validated with the same eligibility floor as session rules.
  const projectRules = msg.projectRules
  if (projectRules !== undefined) {
    if (!Array.isArray(projectRules)) {
      sendSessionError(ws, ctx, 'projectRules must be an array')
      return
    }
    for (let i = 0; i < projectRules.length; i++) {
      const rule = projectRules[i]
      if (!rule || typeof rule !== 'object') {
        sendSessionError(ws, ctx, `projectRules[${i}]: not an object`)
        return
      }
      if (typeof rule.tool !== 'string' || !rule.tool.trim()) {
        sendSessionError(ws, ctx, `projectRules[${i}]: missing tool name`)
        return
      }
      if (rule.decision !== 'allow' && rule.decision !== 'deny') {
        sendSessionError(ws, ctx, `projectRules[${i}]: decision must be 'allow' or 'deny'`)
        return
      }
      if (rule.decision === 'allow' && NEVER_AUTO_ALLOW.has(rule.tool)) {
        sendSessionError(ws, ctx, `projectRules[${i}]: tool '${rule.tool}' cannot be auto-allowed`)
        return
      }
      if (rule.decision === 'allow' && !ELIGIBLE_TOOLS.has(rule.tool)) {
        sendSessionError(ws, ctx, `projectRules[${i}]: tool '${rule.tool}' is not eligible for permission rules`)
        return
      }
      // #6803 — optional path/glob scope: a non-empty string when present.
      if (rule.path !== undefined && (typeof rule.path !== 'string' || !rule.path.trim())) {
        sendSessionError(ws, ctx, `projectRules[${i}]: path scope must be a non-empty string`)
        return
      }
    }
  }

  const sessionId = msg.sessionId || client.activeSessionId
  const entry = resolveSessionOrError(ws, ctx, msg, client)
  if (!entry) return

  // #6829 — the two halves have DIFFERENT capability gates. Session rules need
  // the session-rule setter (`setPermissionRules` — absent on codex by design,
  // so it keeps advertising sessionRules:false). Durable project rules need only
  // the persistent re-seed setter (`setPersistentPermissionRules` — which codex
  // HAS since #6829). Gating the whole handler on `setPermissionRules` made the
  // projectRules remove/clear path dead on codex: durable rules could be CREATED
  // (allowAlways resolves inside the PermissionManager, no handler involved) but
  // never removed from any client.
  const supportsSessionRules = typeof entry.session?.setPermissionRules === 'function'

  if (projectRules === undefined) {
    // Session-rules-only request — unchanged legacy gate: providers without the
    // session-rule setter (codex, cli, tui, gemini) are rejected.
    if (!requireSessionMethod(ws, ctx, entry, 'setPermissionRules', 'This provider does not support permission rules')) {
      return
    }
  } else {
    // projectRules present — the durable half needs the persistent setter (all
    // in-process-permission providers: sdk / byok / codex). Providers with no
    // PermissionManager at all stay rejected, as before.
    if (!requireSessionMethod(ws, ctx, entry, 'setPersistentPermissionRules', 'This provider does not support persistent permission rules')) {
      return
    }
    // A NON-EMPTY session-rule set aimed at a provider without the session-rule
    // setter must fail loudly, not be silently dropped. The rules:[] echo the
    // clients send alongside a project-rule removal is a no-op and passes.
    if (!supportsSessionRules && rules.length > 0) {
      sendSessionError(ws, ctx, 'This provider does not support session permission rules')
      return
    }
  }

  if (supportsSessionRules) {
    entry.session.setPermissionRules(rules)
  }

  // #6771 — apply the durable project-rule replacement (if any) to the store,
  // then re-seed THIS session's in-memory persistent set so it takes effect
  // immediately. The store is keyed by the session's cwd. (The persistent-setter
  // gate above already guaranteed the method exists on this path.)
  const ruleStore = ctx.sessions.sessionManager?.permissionRuleStore
  if (projectRules !== undefined && ruleStore && typeof ruleStore.setRules === 'function') {
    const stored = ruleStore.setRules(entry.session.cwd, projectRules)
    entry.session.setPersistentPermissionRules(stored)
  }

  // Audit the whitelist change
  if (ctx.permissions.permissionAudit) {
    ctx.permissions.permissionAudit.logWhitelistChange({
      clientId: client.id,
      sessionId,
      rules,
    })
  }

  // Broadcast updated rules to all session clients. #6771 — include the durable
  // persistentRules so the rules surfaces show session AND project grants.
  const currentRules = entry.session.getPermissionRules ? entry.session.getPermissionRules() : rules
  const persistentRules = typeof entry.session.getPersistentPermissionRules === 'function'
    ? entry.session.getPersistentPermissionRules()
    : []
  ctx.transport.broadcastToSession(sessionId, { type: 'permission_rules_updated', rules: currentRules, persistentRules, sessionId })
  // #4828: session-scoped.
  loggerForSession('ws', sessionId).info(`Permission rules updated by ${client.id} on session ${sessionId}: ${rules.length} session rule(s)${projectRules !== undefined ? `, ${projectRules.length} project rule(s)` : ''}`)
}

/**
 * #6824 — enable/disable an already-configured MCP server for the active
 * session (runtime toggle, not add/remove). Only the BYOK lane runs an
 * in-daemon MCP fleet that can be parked/unparked, so this rejects other
 * providers with a capability error the client uses to keep its toggle hidden.
 *
 * AUTH: routed through `resolveSession`, which enforces session-token
 * binding — a pairing-bound client may only act on ITS OWN session; a bound
 * token naming a different session resolves to no entry and is rejected. This
 * is the own-session gate, not the host-authority (unbound-only) gate that
 * `set_permission_rules` uses: enabling a server can never ADD an untrusted
 * one (the fleet re-runs the trust gate on unpark) and disabling only REDUCES
 * capability, so neither direction is the privilege escalation that rule-
 * setting is. Every rejection — validation, session resolution, capability,
 * unknown server — echoes `requestId` (when supplied) with a stable code
 * (MCP_SERVER_NOT_APPLIED / MCP_SERVER_TOGGLE_UNSUPPORTED /
 * MCP_SERVER_NOT_FOUND), the same echo discipline as the set_model /
 * set_permission_mode / set_thinking_level NOT_APPLIED family.
 *
 * On success the session re-emits `mcp_servers` (broadcast to every subscriber
 * → multi-device consistency), so this handler does not send its own ack — the
 * updated list IS the confirmation.
 */
async function handleSetMcpServerEnabled(ws, client, msg, ctx) {
  const requestId = msg?.requestId
  const sessionId = msg?.sessionId || client?.activeSessionId
  const errorData = sessionId ? { sessionId } : undefined
  const server = typeof msg?.server === 'string' ? msg.server.trim() : ''
  if (!server) {
    sendError(ws, requestId, 'MCP_SERVER_NOT_APPLIED', 'set_mcp_server_enabled requires a non-empty `server` name', errorData, ctx)
    return
  }
  if (typeof msg?.enabled !== 'boolean') {
    sendError(ws, requestId, 'MCP_SERVER_NOT_APPLIED', 'set_mcp_server_enabled requires a boolean `enabled`', errorData, ctx)
    return
  }

  // Session resolution failures (no active session, or a bound token naming a
  // DIFFERENT session — resolveSession enforces the binding) echo requestId +
  // the stable NOT_APPLIED code, mirroring handleSetThinkingLevel, rather than
  // resolveSessionOrError's code-less session_error, so the doc-block contract
  // ("every rejection echoes requestId with a stable code") holds on ALL paths.
  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    sendError(ws, requestId, 'MCP_SERVER_NOT_APPLIED', 'No active session', errorData, ctx)
    return
  }

  // Capability gate — only providers that expose `setMcpServerEnabled` (the
  // BYOK lane) can toggle. Others ride the claude binary's own MCP config.
  if (!entry.session || typeof entry.session.setMcpServerEnabled !== 'function') {
    sendError(ws, requestId, 'MCP_SERVER_TOGGLE_UNSUPPORTED',
      'This provider does not support enabling/disabling MCP servers (its MCP config is managed by the underlying CLI).',
      errorData, ctx)
    return
  }

  try {
    const result = await entry.session.setMcpServerEnabled(server, msg.enabled)
    if (!result || result.found === false) {
      sendError(ws, requestId, 'MCP_SERVER_NOT_FOUND', `No configured MCP server named '${server}' for this session.`, errorData, ctx)
      return
    }
    // The session re-emits `mcp_servers` on a real change (forwarded to all
    // subscribers). Persist immediately so a crash inside the debounce window
    // can't lose the parked-set change — same discipline as the permission-rule
    // and per-session-setting handlers.
    if (result.changed) {
      try {
        ctx.sessions.sessionManager?.serializeState?.()
      } catch (err) {
        loggerForSession('ws', sessionId).warn(`Failed to persist disabledMcpServers for ${sessionId}: ${err?.message || err}`)
      }
    }
    loggerForSession('ws', sessionId).info(`MCP server '${server}' ${msg.enabled ? 'enabled' : 'disabled'} by ${client.id} on session ${sessionId} (changed=${result.changed})`)
  } catch (err) {
    sendError(ws, requestId, 'MCP_SERVER_NOT_APPLIED', `Failed to ${msg.enabled ? 'enable' : 'disable'} MCP server '${server}': ${err?.message || String(err)}`, errorData, ctx)
  }
}

/**
 * #6822 — submit a pasted OAuth authorization code for a remote MCP server that
 * reported `oauth-required`. The daemon redeems the code (holding the PKCE
 * verifier + state server-side), persists the tokens encrypted at rest, and
 * reconnects the server authenticated. Only the BYOK lane runs an in-daemon MCP
 * fleet, so this rejects other providers with a capability error.
 *
 * AUTH: identical own-session gate as `set_mcp_server_enabled` (routed through
 * `resolveSession`, which enforces session-token binding). Redeeming a code can
 * only authorize the server the user is already trying to connect — it never
 * escalates. Every rejection echoes `requestId` (when supplied) with a stable
 * code (MCP_AUTH_NOT_APPLIED / MCP_AUTH_UNSUPPORTED / MCP_AUTH_NOT_FOUND /
 * MCP_AUTH_FAILED). On success the session re-emits `mcp_servers` (the new
 * status IS the confirmation) — no separate ack. The `code` and any token are
 * NEVER logged.
 */
async function handleSubmitMcpAuthCode(ws, client, msg, ctx) {
  const requestId = msg?.requestId
  const sessionId = msg?.sessionId || client?.activeSessionId
  const errorData = sessionId ? { sessionId } : undefined
  const server = typeof msg?.server === 'string' ? msg.server.trim() : ''
  const code = typeof msg?.code === 'string' ? msg.code.trim() : ''
  if (!server) {
    sendError(ws, requestId, 'MCP_AUTH_NOT_APPLIED', 'submit_mcp_auth_code requires a non-empty `server` name', errorData, ctx)
    return
  }
  if (!code) {
    sendError(ws, requestId, 'MCP_AUTH_NOT_APPLIED', 'submit_mcp_auth_code requires a non-empty `code`', errorData, ctx)
    return
  }

  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    sendError(ws, requestId, 'MCP_AUTH_NOT_APPLIED', 'No active session', errorData, ctx)
    return
  }

  if (!entry.session || typeof entry.session.submitMcpAuthCode !== 'function') {
    sendError(ws, requestId, 'MCP_AUTH_UNSUPPORTED',
      'This provider does not support MCP OAuth authorization (its MCP config is managed by the underlying CLI).',
      errorData, ctx)
    return
  }

  try {
    const result = await entry.session.submitMcpAuthCode(server, code)
    if (!result || result.found === false) {
      sendError(ws, requestId, 'MCP_AUTH_NOT_FOUND', `No configured MCP server named '${server}' awaiting authorization for this session.`, errorData, ctx)
      return
    }
    if (result.ok === false) {
      // Value-free reason — redemption failed (wrong/expired code, AS error).
      sendError(ws, requestId, 'MCP_AUTH_FAILED', result.error || `Authorization for MCP server '${server}' failed.`, errorData, ctx)
      return
    }
    // Success: the session re-emitted `mcp_servers` (status now connected or,
    // if the server still rejects, oauth-required again). Never log the code.
    loggerForSession('ws', sessionId).info(`MCP server '${server}' authorization completed by ${client.id} on session ${sessionId} (status=${result.status || 'unknown'})`)
  } catch (err) {
    sendError(ws, requestId, 'MCP_AUTH_FAILED', `Authorization for MCP server '${server}' failed: ${err?.message || String(err)}`, errorData, ctx)
  }
}

// #4664: assemble the per-session-setting WS handlers from the registry.
// Each setting's `requestType` (e.g. `'set_prompt_evaluator'`) is the
// message-type key the dispatcher looks up; the factory-built handler
// covers payload validation, session resolution, setter invocation,
// broadcast, and immediate persist with the same shape every existing
// hand-written handler used. Adding a new setting means appending one
// entry to PER_SESSION_SETTINGS — no new handler boilerplate.
const perSessionSettingHandlers = {}
for (const settingDef of PER_SESSION_SETTINGS) {
  perSessionSettingHandlers[settingDef.requestType] = buildPerSessionSettingHandler(settingDef)
}

/**
 * #6543 (IDE P3 feature B) — reply to a `get_permission_input` pull. The
 * `permission_request` broadcast truncates `input` at ~10K (secret-safe), so a
 * client building a per-hunk pre-write diff pulls the FULL (still secret-
 * redacted) tool input by requestId.
 *
 * SECURITY — session-bound, read-only, redacted:
 *   1. The requestId → session mapping (`permissionSessionMap`, populated for
 *      both the SDK and hook dispatch paths) locates the owning session.
 *   2. Authorization is IDENTICAL to `permission_response`: a bound client must
 *      own that session; an unbound client must be a viewer of it
 *      (`isSessionViewer`). An unauthorized (or unknown) request gets
 *      `found:false` with NO input — it can never read another session's input.
 *   3. The raw input (`session._pendingPermissions`, the back-compat accessor
 *      onto the session's PermissionManager) is re-run through `sanitizeToolInput`
 *      with the larger `PULL_MAX_INPUT_CHARS` cap — for the tool_input object the
 *      KEY-NAME + VALUE-SHAPE secret passes run on every value regardless of the
 *      cap, so a higher cap never weakens redaction, only the truncation point.
 */
function handleGetPermissionInput(ws, client, msg, ctx) {
  const requestId = msg.requestId
  const send = (fields) => ctx.transport.send(ws, { type: 'permission_input', requestId, ...fields })
  const notFound = (code, message) => send({ found: false, error: { code, message } })

  const sessionId = ctx.permissions.permissionSessionMap.get(requestId)
  if (!sessionId) return notFound('NOT_FOUND', 'No pending permission for that request.')

  // Same authority gate as permission_response — a client may only read the
  // input for a permission it could itself answer.
  if (isBoundClient(client)) {
    if (client.boundSessionId !== sessionId) return notFound('NOT_FOUND', 'No pending permission for that request.')
  } else if (!isSessionViewer(client, sessionId)) {
    return notFound('NOT_FOUND', 'No pending permission for that request.')
  }

  const sess = ctx.sessions.sessionManager?.getSession?.(sessionId)?.session
  const pending = sess?._pendingPermissions?.get(requestId)
  if (!pending) return notFound('NOT_PENDING', 'That permission is no longer pending (resolved or expired).')

  const tool = sess?._lastPermissionData?.get(requestId)?.tool
  // #6551 — memoize the redacted pull on the pending entry so repeated pulls for
  // the same requestId don't re-run the full redactDeep tree-walk + JSON.stringify
  // per call. The pending entry is deleted at every resolve/timeout/abort site, so
  // the memo auto-invalidates with it (no separate cache-invalidation wiring). The
  // input is treated as immutable once pending, so the cached value stays correct.
  if (pending._redactedPull === undefined) {
    pending._redactedPull = sanitizeToolInput(pending.input, { maxChars: PULL_MAX_INPUT_CHARS })
  }
  return send({ found: true, tool, input: pending._redactedPull })
}

/**
 * #6974 — MCP config-MUTATION gate: require the STRICT PRIMARY token class
 * (`client.isPrimaryToken === true`) before any validation or write.
 *
 * Why strict-primary rather than the "any unbound client" host-authority bar the
 * credential-write (#5155) / permission-rule / file-git (#6541) gates use: those
 * gates reject only `client.boundSessionId`, which leaves the unbound
 * linking-mode pairing token — an ordinary paired phone — with full authority. A
 * configured MCP server is a command this daemon SPAWNS, so an add is arbitrary
 * host code execution, which is the same escalation class as creating a
 * `user-shell` session, `terminal_input`, `revoke_token` and
 * `orchestration_run_start` — every one of which checks strict
 * `client.isPrimaryToken === true` (docs/security/bearer-token-authority.md,
 * "The WS primary-token gate"). #6974's first cut rejected only bound tokens
 * while its own error message told the user to "use the primary API token from a
 * device with physical access": the message was right and the gate was one tier
 * too weak (#7001 review).
 *
 * REMOVE carries the same gate. It only reduces capability, but it still mutates
 * a host-owned file, and a non-primary client able to delete servers could
 * silently strip a session's tooling out from under its owner.
 *
 * There is no shared cross-surface helper to import: each surface defines its own
 * local reject helper so the error CODE names the surface that refused
 * (`rejectMutationIfBound` in file-handlers.js, `rejectCredentialWriteIfBound` in
 * credential-handlers.js, `guardAction` in orchestration-handlers.js). This
 * follows that convention exactly — strict `!== true` comparison, an `op`
 * parameter for the log line, and a surface-specific code.
 *
 * Logging uses `sessionLogger` (not `loggerForSession`) because a non-primary
 * client is frequently UNBOUND — `loggerForSession` throws on an absent sessionId,
 * which would turn a rejection into a 500-shaped throw.
 *
 * @returns {boolean} true if the caller was rejected (handler must return).
 */
function rejectMcpConfigWriteUnlessPrimary(ws, client, msg, ctx, op) {
  if (client?.isPrimaryToken === true) return false
  // A non-primary client attempting a host-level config write is a potential
  // privilege-escalation signal — log it (with the client id + binding) so it
  // surfaces in triage, the same discipline as token-handlers.js.
  sessionLogger(client?.boundSessionId).warn(
    `Client ${client?.id}${client?.boundSessionId ? ` (bound to ${client.boundSessionId})` : ' (unbound, non-primary)'} attempted ${op} — rejected (MCP config writes require the primary token)`,
  )
  sendError(
    ws,
    msg?.requestId,
    'MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT',
    'Pairing-issued tokens cannot add or remove MCP servers — a configured MCP server is a command this machine will run. Use the primary API token from a device with physical access to this machine.',
    undefined,
    ctx,
  )
  return true
}

/**
 * #6974 — add a brand-new MCP server, persisting it to the user's MCP config.
 *
 * AUTH: two gates, in this order. (1) strict-primary — anything that is not the
 * primary token class is refused up front by
 * `rejectMcpConfigWriteUnlessPrimary`, BEFORE any validation, session resolve,
 * config read or payload logging, so a non-primary client's payload never
 * reaches the config file. (2) own-session — `resolveSession` still enforces
 * session-token binding for the primary client's target session.
 *
 * Only the BYOK lane runs an in-daemon MCP fleet it can mutate, so other
 * providers reject with `MCP_CONFIG_UNSUPPORTED` (their MCP config is managed by
 * the underlying CLI). Every rejection echoes `requestId` with a stable code
 * (MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT / MCP_SERVER_ADD_NOT_APPLIED /
 * MCP_CONFIG_UNSUPPORTED / MCP_SERVER_EXISTS / MCP_SERVER_ADD_TRUST_DENIED), the
 * same echo discipline as the #6824 toggle family.
 *
 * The user's spawn-trust decision is taken BEFORE the config is written (#7001),
 * so a denied add leaves no entry behind; the denial surfaces as
 * `MCP_SERVER_ADD_TRUST_DENIED` rather than a generic failure.
 *
 * As with removal, a successful request gets its own stamped copy. Any
 * subscriber can see the same name in an unrelated list before this settles.
 */
async function handleAddMcpServer(ws, client, msg, ctx) {
  if (rejectMcpConfigWriteUnlessPrimary(ws, client, msg, ctx, 'add_mcp_server')) return
  const requestId = msg?.requestId
  const sessionId = msg?.sessionId || client?.activeSessionId
  const errorData = sessionId ? { sessionId } : undefined
  const name = typeof msg?.name === 'string' ? msg.name.trim() : ''
  if (!name) {
    sendError(ws, requestId, 'MCP_SERVER_ADD_NOT_APPLIED', 'add_mcp_server requires a non-empty `name`', errorData, ctx)
    return
  }
  if (!msg?.config || typeof msg.config !== 'object' || Array.isArray(msg.config)) {
    sendError(ws, requestId, 'MCP_SERVER_ADD_NOT_APPLIED', 'add_mcp_server requires a `config` object', errorData, ctx)
    return
  }
  const scope = msg?.scope === 'project' ? 'project' : 'user'

  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    sendError(ws, requestId, 'MCP_SERVER_ADD_NOT_APPLIED', 'No active session', errorData, ctx)
    return
  }
  if (!entry.session || typeof entry.session.addMcpServer !== 'function') {
    sendError(ws, requestId, 'MCP_CONFIG_UNSUPPORTED',
      'This provider does not support adding MCP servers (its MCP config is managed by the underlying CLI).',
      errorData, ctx)
    return
  }

  try {
    const result = await entry.session.addMcpServer(name, msg.config, scope, {
      isAuthorized: authorizedFor(ctx, client),
      deferBlockedSnapshot: true,
    })
    if (!result || result.ok !== true) {
      // #7001: a denied spawn-trust prompt is a distinct outcome from a failure —
      // nothing was written, and the client should say "you declined" rather than
      // "the add failed".
      const code = result?.code === 'EXISTS'
        ? 'MCP_SERVER_EXISTS'
        : result?.code === 'TRUST_DENIED'
          ? 'MCP_SERVER_ADD_TRUST_DENIED'
          : 'MCP_SERVER_ADD_NOT_APPLIED'
      sendError(ws, requestId, code, result?.error || `Failed to add MCP server '${name}'.`, errorData, ctx)
      return
    }
    // Log the NAME and scope only — never the command, args, env, url or headers
    // (they routinely carry tokens and local paths).
    //
    // sessionLogger, not loggerForSession: `sessionId` is undefined whenever the
    // request carried no sessionId and the client has no activeSessionId (the
    // single-session cliSession adapter still resolves an entry for a null sid),
    // and loggerForSession THROWS on an absent sessionId — inside this try/catch
    // that turned a SUCCESSFUL mutation into an MCP_SERVER_ADD_NOT_APPLIED
    // rejection (#7001 review).
    sessionLogger(sessionId).info(
      `MCP server '${name}' added in ${scope} scope by ${client.id} on session ${sessionId} (status=${result.status})`,
    )
    // #7002: a group/world-readable MCP config that just received env/headers.
    // Operator-visible warning only — the message names the file and its mode and
    // never echoes a secret value, and the add itself succeeded, so this must not
    // turn into an error frame.
    if (result.warning) sessionLogger(sessionId).warn(`MCP config permissions: ${result.warning}`)
    sendMcpServerAck(ws, entry, sessionId, requestId, ctx)
  } catch (err) {
    sendError(ws, requestId, 'MCP_SERVER_ADD_NOT_APPLIED',
      `Failed to add MCP server '${name}': ${err?.message || String(err)}`, errorData, ctx)
  }
}

/**
 * Send the requesting socket the post-mutation `mcp_servers` list stamped
 * with the request's id. Best effort: the mutation has already succeeded.
 *
 * `sessionId` is the key `resolveSession` looked the entry up by, i.e. the
 * SessionManager id the event normalizer stamps on the ordinary broadcast; it is
 * omitted when empty (the legacy single-session path), matching that stamp.
 */
function sendMcpServerAck(ws, entry, sessionId, requestId, ctx, warning) {
  const hasRequestId = typeof requestId === 'string' && requestId.length >= 1 && requestId.length <= 128
  if (!hasRequestId && !warning) return
  try {
    const snapshot = entry.session.getMcpServersSnapshot?.({ current: true })
    if (!snapshot || !Array.isArray(snapshot.servers)) {
      sessionLogger(sessionId).warn('MCP change succeeded but the session has no server list snapshot — no acknowledgement sent')
      return
    }
    ctx.transport.send(ws, {
      type: 'mcp_servers',
      ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
      servers: snapshot.servers,
      ...(hasRequestId ? { requestId } : {}),
      ...(warning ? { warning } : {}),
    })
  } catch (err) {
    sessionLogger(sessionId).warn(`Failed to send MCP acknowledgement: ${err?.message || err}`)
  }
}

/**
 * #6974 — permanently remove a configured MCP server from the user's MCP config.
 *
 * Same two-gate AUTH as `handleAddMcpServer` (strict-primary first, then
 * own-session), same capability gate, same requestId echo discipline. A name
 * absent from the REQUESTED scope yields `MCP_SERVER_NOT_FOUND` and no write —
 * a remove never silently jumps scope to find something to delete.
 *
 * On success the session re-emits `mcp_servers` to every subscriber, but that
 * broadcast cannot say WHICH request it answers and may still contain the name
 * (removing the in-effect definition promotes the one it shadowed; removing a
 * shadowed one changes nothing). So, when the request carried a `requestId`, the
 * requesting socket additionally gets its own copy of the current list stamped
 * with that id (#8561). Only that socket: the stamp is an acknowledgement, not
 * state, and the session's cached snapshot never carries it.
 */
async function handleRemoveMcpServer(ws, client, msg, ctx) {
  if (rejectMcpConfigWriteUnlessPrimary(ws, client, msg, ctx, 'remove_mcp_server')) return
  const requestId = msg?.requestId
  const sessionId = msg?.sessionId || client?.activeSessionId
  const errorData = sessionId ? { sessionId } : undefined
  const name = typeof msg?.name === 'string' ? msg.name.trim() : ''
  if (!name) {
    sendError(ws, requestId, 'MCP_SERVER_REMOVE_NOT_APPLIED', 'remove_mcp_server requires a non-empty `name`', errorData, ctx)
    return
  }
  const scope = msg?.scope === 'project' ? 'project' : 'user'

  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    sendError(ws, requestId, 'MCP_SERVER_REMOVE_NOT_APPLIED', 'No active session', errorData, ctx)
    return
  }
  if (!entry.session || typeof entry.session.removeMcpServer !== 'function') {
    sendError(ws, requestId, 'MCP_CONFIG_UNSUPPORTED',
      'This provider does not support removing MCP servers (its MCP config is managed by the underlying CLI).',
      errorData, ctx)
    return
  }

  try {
    const result = await entry.session.removeMcpServer(name, scope)
    if (!result || result.ok !== true) {
      sendError(ws, requestId, 'MCP_SERVER_REMOVE_NOT_APPLIED',
        result?.error || `Failed to remove MCP server '${name}'.`, errorData, ctx)
      return
    }
    if (result.found === false) {
      sendError(ws, requestId, 'MCP_SERVER_NOT_FOUND',
        `No MCP server named '${name}' in ${scope} scope.`, errorData, ctx)
      return
    }
    // The parked-set may have lost an entry (a disabled server that was removed),
    // so flush session state immediately rather than waiting on the debounce —
    // same discipline as the #6824 toggle handler.
    try {
      ctx.sessions.sessionManager?.serializeState?.()
    } catch (err) {
      sessionLogger(sessionId).warn(`Failed to persist session state after MCP remove on ${sessionId}: ${err?.message || err}`)
    }
    // sessionLogger, not loggerForSession — see the note in handleAddMcpServer:
    // an absent sessionId made a successful remove report as REMOVE_NOT_APPLIED.
    sessionLogger(sessionId).info(
      `MCP server '${name}' removed from ${scope} scope by ${client.id} on session ${sessionId}`,
    )
    if (result.warning) sessionLogger(sessionId).warn(`MCP server remove: ${result.warning}`)
    sendMcpServerAck(ws, entry, sessionId, requestId, ctx, result.warning)
  } catch (err) {
    sendError(ws, requestId, 'MCP_SERVER_REMOVE_NOT_APPLIED',
      `Failed to remove MCP server '${name}': ${err?.message || String(err)}`, errorData, ctx)
  }
}

export const settingsHandlers = {
  set_model: handleSetModel,
  set_permission_mode: handleSetPermissionMode,
  permission_response: handlePermissionResponse,
  // #6543 (IDE P3 feature B): pull the full redacted tool input for a pre-write diff.
  get_permission_input: handleGetPermissionInput,
  query_permission_audit: handleQueryPermissionAudit,
  list_providers: handleListProviders,
  set_thinking_level: handleSetThinkingLevel,
  set_permission_rules: handleSetPermissionRules,
  // #6824: per-server MCP enable/disable (BYOK lane; capability-gated).
  set_mcp_server_enabled: handleSetMcpServerEnabled,
  // #6822: submit a pasted OAuth authorization code (BYOK lane; capability-gated).
  submit_mcp_auth_code: handleSubmitMcpAuthCode,
  // #6974: MCP config MUTATION — add/remove a server (BYOK lane;
  // capability-gated AND strict-primary gated: anything that is not the primary
  // token class is refused, since a configured server is host code execution).
  add_mcp_server: handleAddMcpServer,
  remove_mcp_server: handleRemoveMcpServer,
  // promptEvaluatorSkipPattern keeps its bespoke handler because the
  // payload shape (string-or-null + pre-validation regex compile to
  // surface a distinct error code) doesn't fit the boolean/string
  // factory. The other three per-session settings come from the
  // registry above.
  set_prompt_evaluator_skip_pattern: handleSetPromptEvaluatorSkipPattern,
  ...perSessionSettingHandlers,
  // Skills + credential handlers split into sibling modules (audit P2-4).
  ...skillsHandlers,
  ...credentialHandlers,
  // Per-folder trust for project settings (primary-only; see folder-trust-handlers.js).
  ...folderTrustHandlers,
  // Connect/disconnect OpenRouter from the dashboard (primary-only; #9579).
  ...providerConnectHandlers,
}

export { ELIGIBLE_TOOLS, NEVER_AUTO_ALLOW }
