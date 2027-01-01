import { ServerSessionStatusSchema, ServerActivityDeltaSchema } from '@chroxy/protocol'
import { createLogger } from './logger.js'
import { getRegistryForProvider, resolveRosterProvider } from './models.js'
import { settlePush } from './push.js'
import { terminalMirrorRecipient } from './handler-utils.js'
import { isBoundClient } from './environments/authority.js'
import { broadcastRosterPerRecipient } from './roster-broadcast.js'
import { getProviderRuntimeInfo } from './providers.js'
import { broadcastProviderRuntimeInfo } from './provider-runtime-info.js'
import { buildFolderTrustStateMessageForDisplay, noteFolderTrustFrame } from './folder-trust-wire.js'
import { MODEL_UNSUPPORTED_CODE } from './codex-model-rejections.js'
import { canReceiveStartupRestoreReport } from './ws-history.js'

const log = createLogger('ws-forwarding')

// #5515 (epic #5514): the stream message types we stamp with a broadcast-time
// wall-clock serverTs so clients can measure token-to-render latency.
const STREAM_TS_TYPES = new Set(['stream_start', 'stream_delta', 'stream_end'])

// #5515: stamp a wall-clock (ms epoch) serverTs on a stream message at the
// moment it is handed to broadcast. Wall-clock — not the #5414 monotonic
// watchdog clock — because the field crosses machines; clients treat it as
// skew-prone and derive one-way numbers from the RTT split, not raw
// subtraction. Returns a new object so we never mutate a caller's message
// (the normalizer/flush callers build fresh literals, but this keeps the
// helper safe regardless). No-op for non-stream messages.
function withServerTs(msg) {
  if (!msg || !STREAM_TS_TYPES.has(msg.type)) return msg
  return { ...msg, serverTs: Date.now() }
}

// #5515 — emit→broadcast instrumentation. The provider (sdk-session) stamps the
// monotonic time it emitted a delta onto the event (`_emitMonoMs`); we compute
// the time spent inside the server (coalescing buffer + forwarding) here and
// log a throttled p50/p95 summary so the coalescing buffer can be confirmed as
// the only meaningful server-side cost. Monotonic both ends (same process), so
// this is a true elapsed duration — unlike the cross-machine serverTs field.
const _emitToBroadcastSamples = []
const EMIT_BROADCAST_RING = 200
let _lastEmitBroadcastLogMs = 0
const EMIT_BROADCAST_LOG_INTERVAL_MS = 5000

function recordEmitToBroadcast(emitMonoMs) {
  if (typeof emitMonoMs !== 'number') return
  const elapsed = Number(process.hrtime.bigint() / 1_000_000n) - emitMonoMs
  if (!Number.isFinite(elapsed) || elapsed < 0) return
  _emitToBroadcastSamples.push(elapsed)
  if (_emitToBroadcastSamples.length > EMIT_BROADCAST_RING) _emitToBroadcastSamples.shift()
  const now = Date.now()
  if (now - _lastEmitBroadcastLogMs < EMIT_BROADCAST_LOG_INTERVAL_MS) return
  _lastEmitBroadcastLogMs = now
  const sorted = [..._emitToBroadcastSamples].sort((a, b) => a - b)
  // Standard nearest-rank: ceil(q*n) - 1, clamped to [0, n-1]. floor(q*n)
  // biases one position high and makes p95 the max for small n (#5520 review).
  const p = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
  log.debug(`[latency] emit→broadcast n=${sorted.length} p50=${Math.round(p(0.5))}ms p95=${Math.round(p(0.95))}ms`)
}

// #5313 (WP-1.3) — wrap a forwarding listener so a throw in its body (almost
// always a broadcast to a torn-down client, or a downstream devPreview call)
// can't unwind the EventEmitter's emit() in the emitting code (session-manager /
// CliSession / devPreview) and crash the whole daemon over one bad event. Logs
// with a label for triage, then swallows. Used for the small one-liner
// forwarders; the two large normalizer-driven listeners use inline try/catch.
function safeForward(label, fn) {
  return (...args) => {
    try {
      fn(...args)
    } catch (err) {
      log.error(`forwarding listener "${label}" threw: ${err?.message || err}${err?.stack ? '\n' + err.stack : ''}`)
    }
  }
}

/**
 * Set up event forwarding from backends to clients via EventNormalizer.
 *
 * @param {Object} ctx
 * @param {EventNormalizer} ctx.normalizer
 * @param {Object|null} ctx.sessionManager
 * @param {Object|null} ctx.cliSession
 * @param {Object|null} ctx.devPreview
 * @param {Object|null} ctx.pushManager
 * @param {Map} ctx.permissionSessionMap
 * @param {Map} ctx.questionSessionMap
 * @param {Function} ctx.broadcast - (message, filter?) => void
 * @param {Function} ctx.broadcastToSession - (sessionId, message, filter?) => void
 */
/**
 * Events the LEGACY single-CLI path forwards through the normalizer.
 *
 * Exported so tests can iterate the real list rather than a copy — a hand-maintained
 * duplicate in a test cannot fail when this list grows, which is exactly the false
 * assurance #7096's first attempt shipped.
 */
export const FORWARDED_CLI_EVENTS = Object.freeze([
    'ready', 'stream_start', 'stream_delta', 'stream_end',
    'message', 'tool_start', 'tool_result', 'result', 'error',
    'user_question', 'agent_spawned', 'agent_completed',
    'plan_started', 'plan_ready', 'mcp_servers',
    'permission_expired', 'skill_changed', 'skill_trust_request', 'skill_trust_granted',
    'stopped',
  ])

export function setupForwarding(ctx) {
  const {
    normalizer,
    sessionManager,
    cliSession,
    broadcast,
    broadcastToSession,
  } = ctx

  // Wire the normalizer's timer-based delta flush to broadcast
  normalizer.onFlush = (entries) => {
    for (const { sessionId, messageId, delta, emitMonoMs, thinking } of entries) {
      recordEmitToBroadcast(emitMonoMs)
      // #6818: stamp `thinking: true` back on so a coalesced reasoning frame
      // routes to the thinking bubble, not the response slot. Absent for
      // response text (byte-identical to pre-#6818).
      const msg = { type: 'stream_delta', messageId, delta }
      if (thinking) msg.thinking = true
      if (sessionId) {
        broadcastToSession(sessionId, withServerTs(msg))
      } else {
        broadcast(withServerTs(msg))
      }
    }
  }

  if (sessionManager) {
    setupSessionForwarding(normalizer, ctx)
  } else if (cliSession) {
    setupCliForwarding(normalizer, ctx)
  }
}

/**
 * #5835: the single recipient predicate for a session's live-terminal traffic
 * (terminal_output bytes AND terminal_size). A custom broadcastToSession filter
 * OVERRIDES the default session scoping, so this re-asserts it: deliver only to a
 * client that is BOTH a viewer of the session (activeSessionId / subscribedSessionIds)
 * AND opted into its terminal mirror (terminal_subscribe). Opt-in alone must not
 * bypass scoping, and unsubscribing must stop the traffic. Shared so the size
 * broadcast can never reach a different audience than the bytes (#5840 review S2).
 */
function terminalSubscriberFilter(sessionId) {
  return (client) => terminalMirrorRecipient(client, sessionId)
}

/** Multi-session forwarding via normalizer */
function setupSessionForwarding(normalizer, ctx) {
  const { sessionManager, devPreview, checkpointManager, broadcast, broadcastToSession, defaultProvider = null } = ctx

  // #8497: sessions whose turn a `result` ended in the CURRENT synchronous turn
  // end. A provider that finishes a requested Stop with a `result` and then a
  // `stopped` (claude-cli) emits both back to back in one call stack, so the
  // `stopped` that follows must not announce idle a second time. Cleared on a
  // microtask rather than on the next stream_start: a Stop pressed before the
  // next turn produced any output forwards nothing in between, and a flag that
  // outlived the tick would swallow that turn's idle (the stuck-busy bug this
  // exists to fix). The failure mode of the tick scope is a repeated idle, which
  // is idempotent on every client; the failure mode of a longer scope is a
  // session that stays busy forever.
  const idledByResultThisTick = new Set()

  // #8502: sessions whose turn-end `session_list` is already queued for this
  // synchronous turn end. A `result` and a `stopped` that coincide (claude-sdk's
  // quiet acknowledgement of a Stop, claude-cli's close handler) share ONE list.
  const turnEndListQueued = new Set()

  // The `session_list` a turn end refreshes, built AFTER the provider's
  // synchronous teardown rather than inside the emit. claude-sdk, ACP and Codex
  // app-server emit `result` / `stopped` and only then clear `_isBusy`
  // (_clearMessageState), so a list built inside the emit publishes the finished
  // session as busy. `agent_idle` reaches viewers only, and the clients re-derive
  // `isIdle` from this list's rows, so a client that is not viewing the session
  // would end the turn busy. A microtask runs once the emitting call stack
  // unwinds and before any later await; the providers clear busy synchronously in
  // that same stack (checked per provider in #8502).
  //
  // `afterBusyCleared` marks the list the provider itself asked for once its busy
  // window really ended (`busy_cleared`). Every other trigger is skipped while the
  // session reports `busyClearedOwed`: its busy flag outlives the `result` (the
  // jsonl-subprocess family clears it in the child's close handler, a later
  // event-loop turn), so a list built now would publish the finished session as
  // busy AFTER the viewer's agent_idle, and the clients, which re-derive isIdle
  // from the list row even for the active session, would flip back to Working
  // until the child exits. The session states this itself; it is not guessed
  // from `isRunning`, which is also true for a restarted queued turn and for
  // background shells, where the list is correct and wanted.
  const dispatchAwaitingEnd = new Set()

  const queueTurnEndSessionList = (sessionId, { afterBusyCleared = false, liveSession } = {}) => {
    if (turnEndListQueued.has(sessionId)) return
    turnEndListQueued.add(sessionId)
    queueMicrotask(() => {
      turnEndListQueued.delete(sessionId)
      const entry = sessionManager.getSession?.(sessionId)
      if (liveSession && entry?.session !== liveSession) return
      if (sessionManager._destroying || entry?._destroying || entry?.session?._destroying) return
      if (!afterBusyCleared && sessionManager.getSession?.(sessionId)?.session?.busyClearedOwed === true) return
      try {
        executeSideEffects([{ type: 'session_list' }], sessionId, ctx)
      } catch (err) {
        log.error(`deferred session_list after turn end threw for session ${sessionId}: ${err?.message || err}`)
      }
    })
  }

  // #8873: the `session_list` a provider start's outcome refreshes
  // (`session_restore_failed`, `session_start_settled`), coalesced so a burst of
  // outcomes costs one `listSessions()` and one send per client rather than one
  // each. Restored sessions start together at boot, so their failures (and the
  // #8876 deadline timers) arrive together. They arrive as separate timer or I/O
  // callbacks, and Node drains microtasks between callbacks, so a microtask
  // would coalesce only outcomes emitted in one call stack. `setImmediate` runs
  // once per event-loop turn, after every callback of that turn. The list is
  // built when it fires, so it reflects every outcome in the burst.
  let startOutcomeListQueued = false
  let refreshStartupRestoreReport = false
  const queueStartOutcomeSessionList = (bootFailure = false) => {
    refreshStartupRestoreReport ||= bootFailure
    if (!ctx.broadcastSessionList || startOutcomeListQueued) return
    startOutcomeListQueued = true
    setImmediate(() => {
      startOutcomeListQueued = false
      const refresh = refreshStartupRestoreReport
      refreshStartupRestoreReport = false
      try {
        ctx.broadcastSessionList({ refreshStartupRestoreReport: refresh })
      } catch (err) {
        log.error(`deferred session_list after a provider start outcome threw: ${err?.message || err}`)
      }
    })
  }

  sessionManager.on('session_event', ({ sessionId, event, data }) => {
    // #5313 (WP-1.3): this listener runs synchronously inside the
    // SessionManager EventEmitter's emit(). A throw here unwinds emit() and
    // escapes to the emitting code (session-manager), which can crash the
    // whole daemon — taking down every other session — over one bad event.
    // Contain it: wrap the body, log with the session id, and swallow so a
    // single malformed event can't bring down the process.
    try {
    // #10361: the dispatch edge precedes stream_start, which can be delayed or
    // never arrive. Use its existing busy audience and payloads, without its
    // session-list churn. A silent preparation exit refreshes the true state
    // through the same list as a terminal event.
    if (event === 'turn_state') {
      if (data?.active === true) {
        dispatchAwaitingEnd.add(sessionId)
        broadcast({ type: 'session_activity', sessionId, isBusy: true, lastCost: null })
        broadcastToSession(sessionId, { type: 'agent_busy', sessionId })
      } else if (dispatchAwaitingEnd.delete(sessionId)) {
        queueTurnEndSessionList(sessionId, { liveSession: sessionManager.getSession?.(sessionId)?.session })
      }
      return
    }
    if (event === 'provider_runtime_info_changed') {
      broadcastProviderRuntimeInfo(broadcastToSession, sessionId, sessionManager.getSession(sessionId))
      return
    }
    // models_updated is global — not scoped to viewers of one session (unlike
    // broadcastToSession). #7895: it is no longer sent to every client
    // unconditionally either — broadcastRosterPerRecipient fans it out so
    // each connected client receives it only when the tag names a registry
    // their own active session actually uses (see that function's docstring,
    // ./roster-broadcast.js, for the exact per-tag recipient rule).
    // Look up the session's provider so clients receive the provider-scoped
    // defaultModel rather than the Claude-only global. Falls back to the
    // daemon's resolved default when the session is not found (e.g. already
    // destroyed) — same resolution `ws-history.js`'s connect path uses
    // (`resolveRosterProvider`), so a roster this event produces is tagged the
    // same way whether a client learns of it via reconnect or via this live
    // push. (#2993)
    //
    // #7895 — this used to hardcode the fallback tag to `'claude-sdk'` and
    // broadcast ONE message. A claude-cli/claude-tui/claude-byok client keys
    // its roster by the EXACT tag it arrives under
    // (`packages/store-core/src/models-by-provider.ts`), so that single
    // `claude-sdk`-tagged message was delivered and discarded by every other
    // Claude-family client — the same #7756 bug the overlay-reload path was
    // fixed for. `broadcastRosterPerRecipient` (`./roster-broadcast.js`) is
    // that same per-recipient re-tagging, shared rather than re-implemented a
    // third time: a default-registry roster is re-sent once per known
    // Claude-family tag, each copy filtered to the clients that resolve to it;
    // a non-Claude roster (codex, gemini, …) is sent once, unchanged, to its
    // exact-match clients only — untouched from pre-#7895 behaviour.
    if (event === 'models_updated' && data?.models) {
      const sessionEntry = sessionManager.getSession(sessionId)
      const providerName = sessionEntry?.provider ?? null
      const rosterProvider = resolveRosterProvider(providerName, defaultProvider)
      // getRegistryForProvider never returns a falsy value (unknown/null names
      // fall back to defaultRegistry), and resolveRosterProvider never returns
      // a falsy tag either — so this always resolves to a real registry.
      const defaultModel = getRegistryForProvider(rosterProvider).getDefaultModelId()
      broadcastRosterPerRecipient({
        broadcast,
        sessionManager,
        defaultProvider,
        message: { type: 'available_models', models: data.models, defaultModel, provider: rosterProvider },
      })
      return
    }

    // #5665: monthly programmatic-credit meter is machine-wide — broadcast to
    // ALL authenticated clients, not per-session.
    if (event === 'monthly_budget') {
      // The host's spend meter: not for a session-scoped connection.
      broadcast({ type: 'monthly_budget', ...data }, (client) => !isBoundClient(client))
      return
    }

    // #5835 Phase 1: claude-tui live PTY mirror (the remote-viewer / authenticity
    // surface). Broadcast ONLY to clients that explicitly opted into terminal
    // output for THIS session (terminal_subscribe) — not every session
    // subscriber — so a Chat-tab client never pays for raw PTY bytes it isn't
    // rendering. Transient: no history, no normalizer, no serverTs.
    if (event === 'terminal_output') {
      broadcastToSession(
        sessionId,
        { type: 'terminal_output', sessionId, data: typeof data?.data === 'string' ? data.data : '' },
        terminalSubscriberFilter(sessionId),
      )
      return
    }

    // #5835 Phase 2: the authoritative live-PTY grid size changed (a primary
    // viewer drove a resize). Tell every terminal subscriber — the SAME audience
    // as terminal_output (shared terminalSubscriberFilter) — so observers can
    // re-letterbox. cols/rows are already clamped by resizeTerminal.
    if (event === 'terminal_resize') {
      broadcastToSession(
        sessionId,
        { type: 'terminal_size', sessionId, cols: data?.cols, rows: data?.rows },
        terminalSubscriberFilter(sessionId),
      )
      return
    }

    // #8301: a DAEMON-authored user turn (the CI-completion wake, recorded by
    // SessionManager.recordDaemonUserInput). Same wire shape input-handlers.js
    // broadcasts for a typed input, minus `clientId` — there is no sending
    // client, so every viewer of the session renders it. Transient here: the
    // history entry was recorded at the source, which is what a reconnecting
    // client replays. Not routed through the normalizer — like terminal_output
    // above, it is a straight relay with no per-provider shape to normalise.
    if (event === 'user_input') {
      broadcastToSession(sessionId, {
        type: 'user_input',
        sessionId,
        text: typeof data?.text === 'string' ? data.text : '',
        messageId: data?.messageId,
        timestamp: typeof data?.timestamp === 'number' ? data.timestamp : Date.now(),
        // The daemon wrote this turn, not a person. Optional and additive: an
        // older client ignores it and renders the bubble as it always did.
        ...(data?.source === 'daemon' ? { source: 'daemon' } : {}),
      })
      return
    }

    // #8502: a provider whose `result` precedes the end of its busy window (the
    // jsonl-subprocess family: the child is still exiting when the result line is
    // parsed) says so when busy actually clears. Nothing to normalise or relay to
    // a viewer: it exists to refresh the list the clients re-derive busy from.
    if (event === 'busy_cleared') {
      queueTurnEndSessionList(sessionId, { afterBusyCleared: true })
      return
    }

    // An error may leave preparation running (for example, a second send while
    // prompts/get is pending). Its later false edge must still refresh idle.
    if (event === 'result' || event === 'stopped') dispatchAwaitingEnd.delete(sessionId)

    // Sidebar activity feed: lightweight status broadcast to ALL authenticated clients.
    // #7393: not for a `late` thinking stream_start (claude-tui shows a reasoning
    // block that reached the transcript after its turn's `result`). That is a
    // finished turn being decorated, not the session starting work, and nothing
    // would send idle again until the next `result`.
    if (event === 'stream_start' && data?.late !== true) {
      broadcast({ type: 'session_activity', sessionId, isBusy: true, lastCost: null })
    } else if (event === 'result') {
      broadcast({ type: 'session_activity', sessionId, isBusy: false, lastCost: data?.cost ?? null })
      idledByResultThisTick.add(sessionId)
      queueMicrotask(() => idledByResultThisTick.delete(sessionId))
      queueTurnEndSessionList(sessionId)
    }

    // #8497: a requested Stop ends the turn with `stopped` and, on most
    // providers (ACP, Codex app-server, the jsonl-subprocess family), NO
    // `result`. Both clients leave busy on `agent_idle` / `session_activity`,
    // which only a `result` produced, so those sessions stayed busy for good.
    // Announcing idle here covers every provider at the one place they all meet
    // the wire, and `stopped` stays the quiet confirmation. #9241: BaseSession.emit
    // now mints a `result` carrying the `stopped_before_output` marker ahead of a
    // `stopped` for a Stop that came before any output, and that result idles the
    // client first (`idledByResultThisTick`); every other requested Stop still has no
    // `result`, so no chip. Skipped when the same turn end already went idle through
    // a `result`.
    let announceIdle = false
    if (event === 'stopped' && !idledByResultThisTick.has(sessionId)) {
      announceIdle = true
      broadcast({ type: 'session_activity', sessionId, isBusy: false, lastCost: null })
    }
    // Every turn end refreshes the list, including a `stopped` the idle frames
    // were deduped against: the `result` that deduped it queued the list, and the
    // queue is idempotent per synchronous turn end.
    if (event === 'stopped') queueTurnEndSessionList(sessionId)
    // A turn can also end with only an `error` (an SDK query that threw, a BYOK
    // `_emitTurnError`, ACP / Codex `_failTurn`): no `result`, no `stopped`, so no
    // agent_idle or idle ping, and the clients leave busy on nothing else. The
    // list is the one signal left. An `error` that does not end a turn costs one
    // list that reports the session's true state, which is still busy.
    if (event === 'error') queueTurnEndSessionList(sessionId)

    const normCtx = {
      sessionId,
      mode: 'multi',
      getSessionEntry: () => sessionManager.getSession(sessionId),
      announceIdle,
    }
    const result = normalizer.normalize(event, data, normCtx)
    if (!result) return

    // #7745/#7835: creation/subscription can replay before an async provider
    // handshake and project-policy compilation finish. Ready is the first
    // generic event after those facts settle, so refresh the same bounded
    // session-scoped snapshot used by sendSessionInfo. This is deliberately a
    // separate frame: existing ready and boolean capability semantics stay
    // unchanged, while the creating tab converges without a reselect.
    if (event === 'ready') {
      const entry = sessionManager.getSession(sessionId)
      if (entry?.session) {
        result.messages.push({
          msg: {
            type: 'provider_runtime_info',
            sessionId,
            ...getProviderRuntimeInfo(entry.provider, entry.session),
          },
        })
      }
    }

    // Handle delta buffering
    if (result.buffer) {
      // #6818: forward the thinking flag so the coalesced frame reconstructs as
      // a thinking stream_delta on flush.
      normalizer.bufferDelta(sessionId, data.messageId, data.delta, data._emitMonoMs, result.thinking === true)
      return
    }

    // Execute side effects before messages (flush_deltas must happen before stream_end broadcast)
    // #8502: a `result`'s own `session_list` is the queued turn-end one (above),
    // built after the provider's teardown. Running it here too would publish the
    // stale busy row first and a second list straight after it.
    executeSideEffects(
      event === 'result' ? result.sideEffects?.filter((effect) => effect.type !== 'session_list') : result.sideEffects,
      sessionId,
      ctx,
    )
    executeRegistrations(result.registrations, sessionId, ctx)

    // Broadcast messages
    for (const { msg, filter } of result.messages) {
      const stamped = withServerTs(msg)
      // Bounded session attention is visible with the session roster, even
      // when the operator is viewing another session. The broadcaster retains
      // its central bound-session recipient check. All other work stays scoped.
      if (msg.type === 'session_status') {
        const parsed = ServerSessionStatusSchema.safeParse({ ...stamped, sessionId })
        if (parsed.success) broadcast(parsed.data)
      } else if (msg.type === 'activity_delta' && msg.entry?.id === 'decision:session' && msg.entry?.kind === 'decision') {
        const parsed = ServerActivityDeltaSchema.safeParse({ ...stamped, sessionId })
        if (parsed.success && parsed.data.entry.label.length <= 280) {
          const { id, kind, label, status, startedAt, endedAt } = parsed.data.entry
          broadcast({ ...parsed.data, entry: { id, kind, label, status, startedAt, ...(endedAt !== undefined ? { endedAt } : {}) } })
        }
      } else if (filter) {
        broadcastToSession(sessionId, stamped, filter)
      } else {
        broadcastToSession(sessionId, stamped)
      }
    }

    // #8909: a backend model refusal changes the ledger every session on the same
    // codex client reads live, so resend each same-provider session's runtime frame
    // (this one included) and let its picker disable the model. After the event's
    // own messages, so the error reaches clients first. One failing session must
    // not stop the rest, and a failure to enumerate sessions must not abort the
    // rest of this listener, including the afterEffects step below.
    if (event === 'error' && data?.code === MODEL_UNSUPPORTED_CODE) {
      try {
        const provider = sessionManager.getSession(sessionId)?.provider
        const rows = provider ? sessionManager.listSessions() || [] : []
        for (const row of rows) {
          const sid = row?.sessionId
          if (!sid) continue
          try {
            const peer = sessionManager.getSession(sid)
            if (!peer?.session || peer.provider !== provider) continue
            broadcastToSession(sid, withServerTs({
              type: 'provider_runtime_info',
              sessionId: sid,
              ...getProviderRuntimeInfo(peer.provider, peer.session),
            }))
          } catch (err) {
            log.error(`provider_runtime_info refresh after model rejection failed for session ${sid}: ${err?.message || err}`)
          }
        }
      } catch (err) {
        log.error(`provider_runtime_info refresh after model rejection failed: ${err?.message || err}`)
      }
    }

    // #7379: AFTER the broadcast, deliberately. Releasing a permission runs
    // ws-permissions' cleanup() -> tearDownRoute, which unsubscribes the
    // permission-induced viewers of this session — so anything released here
    // must already have been told. Same executor as sideEffects so the two
    // buckets can never grow divergent handling.
    executeSideEffects(result.afterEffects, sessionId, ctx)
    } catch (err) {
      // #5313 (WP-1.3): see the try at the top of this listener.
      const message = err?.message || String(err)
      log.error(`session_event forwarding threw for session ${sessionId} (event=${event}): ${message}${err?.stack ? '\n' + err.stack : ''}`)
    }
  })

  // Session metadata updates (e.g. auto-labeling) — broadcast to ALL clients
  // #5313 (WP-1.3): safeForward — a broadcast throw must not unwind emit().
  sessionManager.on('session_updated', safeForward('session_updated', ({ sessionId, name }) => {
    broadcast({ type: 'session_updated', sessionId, name })
  }))

  // Restore failures — surface to clients so the UI can show a "needs
  // attention" card for sessions whose env vars / provider setup is broken
  // (#2954). History stays on disk; client shows a retry affordance.
  sessionManager.on('session_restore_failed', safeForward('session_restore_failed', (payload, _failureId, meta) => {
    const bootFailure = meta?.replayed === true
    // #9927: a boot retry of an ACKNOWLEDGED parked failure keeps its identity and
    // its acknowledgement, so it is not announced again (the list refresh below
    // still runs).
    if (meta?.acknowledged !== true) {
      broadcast({ type: 'session_restore_failed', ...payload }, bootFailure ? (client) => !canReceiveStartupRestoreReport(client) : undefined)
    }
    // #8861 / #8092: a session re-parked after an ASYNC start failure was already
    // in the last `session_list` (it was live when that went out), and the
    // restore-branch teardown in `_handleAsyncStartFailure` never emits
    // `session_destroyed`, so without a refresh every client's sidebar keeps a
    // clickable entry for a session that no longer exists ("Session not found").
    // Re-sending the list is what removes it.
    queueStartOutcomeSessionList(bootFailure)
  }))

  // #8872: a session whose async start() was still settling went out in
  // `session_list` as `starting`; once the start resolves, re-send the list so
  // every client can open it.
  sessionManager.on('session_start_settled', safeForward('session_start_settled', () => {
    queueStartOutcomeSessionList()
  }))

  // Persist failures — surface to clients so the user knows a session-list
  // mutation (create/rename/destroy) did NOT make it to disk and will be lost on
  // restart, instead of silently believing it was saved (#5714 / #5701). The
  // write is atomic so on-disk state isn't corrupted; this is purely the
  // "your change wasn't saved" signal.
  sessionManager.on('session_persist_failed', safeForward('session_persist_failed', (payload) => {
    broadcast({ type: 'session_persist_failed', ...payload })
  }))

  // #5731 (T6): a FRESH session whose async start() rejected (claude-tui's PTY
  // failing to spawn) is fully destroyed. Without this the client — which just
  // got `session_created` + a success ack — would see only `session_destroyed`
  // and the session would vanish with no reason. Surface it as a per-session
  // error toast, reusing the existing `session_error` message (both clients
  // route it to their error toast) rather than minting a new wire type. The
  // SessionManager emits this synchronously BEFORE `session_destroyed`, so the
  // session is still mapped here and `broadcastToSession` reaches its
  // subscribers. recoverable:false — there's no retry affordance for a fresh
  // session (unlike a failed restore); the user must re-create it.
  sessionManager.on('session_create_failed', safeForward('session_create_failed', ({ sessionId, errorCode, errorMessage, provider }) => {
    if (!sessionId) return
    broadcastToSession(sessionId, {
      type: 'session_error',
      code: errorCode || 'SESSION_START_FAILED',
      // #8981: lets clients tell a refused fresh session apart from every other
      // session_error and record it as a coded chat error. Mirrored by
      // SESSION_CREATE_FAILED_CATEGORY in store-core.
      category: 'create_failed',
      sessionId,
      recoverable: false,
      message: errorMessage
        ? `The session failed to start: ${errorMessage}`
        : `The session failed to start${provider ? ` (${provider})` : ''}.`,
    })
    // #8981: nothing else announces the removal. `session_destroyed` listeners
    // never send a `session_list`, and clients drop a session (and its messages)
    // only when a list omits it, so the failed session would linger in sidebars
    // and a coded entry parked for it would never land. The setImmediate inside
    // fires after the synchronous destroySession that follows this emit, so the
    // list omits the session.
    queueStartOutcomeSessionList()
  }))

  // #5731 (T3): a checkpoint create/delete that couldn't be flushed to disk will
  // be lost (or reappear) on restart. Surface it as a per-session error banner —
  // reuse the existing `session_error` message (both clients route it to their
  // error toast) rather than minting a new wire type. checkpointManager is
  // optional on ctx for legacy single-session callers that don't wire it.
  if (checkpointManager && typeof checkpointManager.on === 'function') {
    checkpointManager.on('checkpoint_persist_failed', safeForward('checkpoint_persist_failed', ({ sessionId, operation }) => {
      if (!sessionId) return
      const what = operation === 'delete' ? 'checkpoint deletion' : 'checkpoint'
      broadcastToSession(sessionId, {
        type: 'session_error',
        code: 'CHECKPOINT_PERSIST_FAILED',
        sessionId,
        recoverable: true,
        message: `Couldn't save your ${what} — it may be lost on restart. Check the daemon's disk space and write permissions.`,
      })
    }))
  }

  // Dev server preview: broadcast tunnel start/stop to clients
  devPreview.on('dev_preview_status', safeForward('dev_preview_status', ({ sessionId, ...message }) => {
    broadcastToSession(sessionId, message)
  }))
  devPreview.on('dev_preview_started', safeForward('dev_preview_started', ({ sessionId, port, url, target, exposure }) => {
    broadcastToSession(sessionId, { type: 'dev_preview', port, url, ...(target ? { target, exposure } : {}) })
  }))
  devPreview.on('dev_preview_stopped', safeForward('dev_preview_stopped', ({ sessionId, port }) => {
    broadcastToSession(sessionId, { type: 'dev_preview_stopped', port })
  }))
  // #5731: a tunnel.stop() that failed during closePreview — the public tunnel
  // (and the exposed local port) may still be live. Surface it as a per-session
  // error banner (reusing `session_error`, like the checkpoint/persist failure
  // paths) so the user can verify / kill cloudflared instead of assuming the
  // port is closed. The slot stays tracked until child exit is confirmed.
  devPreview.on('dev_preview_stop_failed', safeForward('dev_preview_stop_failed', ({ sessionId, port, error }) => {
    if (!sessionId) return
    broadcastToSession(sessionId, {
      type: 'session_error',
      code: 'DEV_PREVIEW_STOP_FAILED',
      sessionId,
      recoverable: true,
      message: `Couldn't fully stop the preview tunnel on port ${port} — it may still be exposed. Check the daemon logs and kill cloudflared manually if needed.${error ? ` (${error})` : ''}`,
    })
  }))

  // Dev server preview: cleanup on session destroy
  sessionManager.on('session_destroyed', safeForward('session_destroyed', ({ sessionId }) => {
    dispatchAwaitingEnd.delete(sessionId)
    devPreview.closeSession(sessionId)
  }))

}

/** Legacy single CLI session forwarding via normalizer */
function setupCliForwarding(normalizer, ctx) {
  const { cliSession, devPreview, broadcast, defaultProvider = null } = ctx

  // #3240: `skill_changed` is forwarded so legacy single-CLI users get the
  // same trust-mismatch broadcast as multi-session mode. The normaliser
  // emits `sessionId: null` here — see the `normCtx` built in the
  // forwarding loop below — which the schema explicitly allows for this
  // path; #3205's dashboard prompt treats null as "applies to whatever
  // CLI is connected".
  // #4756: `stopped` mirrors the multi-session forwarding list (see
  // session-manager.js `_wireSessionEvents` builtinTransient) so the legacy
  // single-CLI path also surfaces the user-initiated Stop confirmation via
  // the normalizer's `session_stopped` wire message.
  // #7096 HAZARD: this path normalises with `sessionId: null` (see normCtx below), and
  // several server schemas declare `sessionId: z.string().optional()` — so `undefined`
  // is legal but `null` is NOT. Before adding an event here, check that its normalizer
  // mapping either omits `sessionId` when absent (the `mcp_servers` / `permission_expired`
  // pattern) or that its schema accepts null (`result`, `skill_changed`,
  // `skill_trust_request` do). An unguarded `sessionId: ctx.sessionId` stamp on a
  // null-rejecting schema makes every frame on this path wire-illegal.
  const FORWARDED_EVENTS = FORWARDED_CLI_EVENTS
  for (const event of FORWARDED_EVENTS) {
    cliSession.on(event, (data) => {
      // #5313 (WP-1.3): same crash shape as the multi-session listener — a
      // throw here unwinds the CliSession EventEmitter's emit() and escapes
      // to the emitting code, which can crash the daemon over one bad event.
      // Contain it: wrap the body, log the event, and swallow.
      try {
        const normCtx = {
          sessionId: null,
          mode: 'legacy-cli',
          getSessionEntry: () => ({
            session: cliSession,
          }),
        }
        const result = normalizer.normalize(event, data, normCtx)
        if (!result) return

        if (result.buffer) {
          // #6818: forward the thinking flag (legacy-CLI path) so a coalesced
          // reasoning frame reconstructs as a thinking stream_delta on flush.
          normalizer.bufferDelta(null, data.messageId, data.delta, data._emitMonoMs, result.thinking === true)
          return
        }

        executeSideEffects(result.sideEffects, null, ctx)
        executeRegistrations(result.registrations, null, ctx)

        for (const { msg, filter } of result.messages) {
          const stamped = withServerTs(msg)
          if (filter) {
            broadcast(stamped, filter)
          } else {
            broadcast(stamped)
          }
        }

        // #7379: after the broadcast — see the multi-session path. This path
        // broadcasts globally rather than per-session, so the unsubscribe hazard
        // does not bite here; the ordering is mirrored anyway so the two paths
        // cannot drift into different semantics for the same effect.
        executeSideEffects(result.afterEffects, null, ctx)
      } catch (err) {
        const message = err?.message || String(err)
        log.error(`legacy-cli forwarding threw (event=${event}): ${message}${err?.stack ? '\n' + err.stack : ''}`)
      }
    })
  }

  devPreview.on('dev_preview_status', safeForward('cli:dev_preview_status', ({ sessionId, ...message }) => {
    if (sessionId === '__legacy__') broadcast({ ...message, sessionId })
  }))
  devPreview.on('dev_preview_started', safeForward('cli:dev_preview_started', ({ sessionId, port, url, target, exposure }) => {
    if (sessionId === '__legacy__') {
      broadcast({ type: 'dev_preview', port, url, ...(target ? { target, exposure } : {}) })
    }
  }))
  devPreview.on('dev_preview_stopped', safeForward('cli:dev_preview_stopped', ({ sessionId, port }) => {
    if (sessionId === '__legacy__') {
      broadcast({ type: 'dev_preview_stopped', port })
    }
  }))
  // #5731: same don't-claim-a-clean-stop surfacing on the legacy CLI path — a
  // failed tunnel.stop() must not be silently dropped here either. Global
  // broadcast (CLI is single-session) so the lone client learns the port may
  // still be exposed.
  devPreview.on('dev_preview_stop_failed', safeForward('cli:dev_preview_stop_failed', ({ sessionId, port, error }) => {
    if (sessionId === '__legacy__') {
      broadcast({
        type: 'session_error',
        code: 'DEV_PREVIEW_STOP_FAILED',
        recoverable: true,
        message: `Couldn't fully stop the preview tunnel on port ${port} — it may still be exposed. Check the daemon logs and kill cloudflared manually if needed.${error ? ` (${error})` : ''}`,
      })
    }
  }))

  // models_updated bypasses normalizer — global broadcast. Legacy single-CLI
  // mode has no sessionManager and exactly one running session, so — unlike
  // the multi-session path above — there is no per-client provider variance
  // to fan out over; every connected client sees the SAME roster tag. Tag it
  // with whatever `ws-history.js`'s legacy connect path
  // (`resolveRosterProvider(null, billingCanary?.defaultProvider)`) would send
  // for this daemon, rather than the literal `'claude-cli'` (#7895): a
  // claude-tui or claude-byok client — or a daemon started with a non-default
  // `config.provider` — keys its roster by that EXACT tag
  // (`packages/store-core/src/models-by-provider.ts`), so a hardcoded
  // `'claude-cli'` was delivered and discarded whenever the connect-time tag
  // disagreed.
  cliSession.on('models_updated', safeForward('cli:models_updated', (data) => {
    if (data?.models) {
      const legacyProvider = resolveRosterProvider(null, defaultProvider)
      const legacyRegistry = getRegistryForProvider(legacyProvider)
      broadcast({ type: 'available_models', models: data.models, defaultModel: legacyRegistry.getDefaultModelId(), provider: legacyProvider })
    }
  }))
}

/** Execute side effect descriptors returned by the normalizer */
function executeSideEffects(sideEffects, sessionId, ctx) {
  if (!sideEffects) return
  const { normalizer, sessionManager, pushManager, broadcast, broadcastToSession, broadcastSessionList, releasePermission } = ctx
  for (const effect of sideEffects) {
    switch (effect.type) {
      case 'session_list':
        if (sessionManager) {
          if (broadcastSessionList) {
            broadcastSessionList()
          } else {
            broadcast({ type: 'session_list', sessions: sessionManager.listSessions() })
          }
        }
        break
      case 'release_permission':
        // #7379: the session says the turn behind this prompt is dead, so the
        // daemon must stop holding (and re-sending) its pending entry. Optional
        // in ctx so a harness that does not wire permissions still forwards
        // events; a no-op when the requestId was never in the HTTP map, which is
        // the normal case for the SDK path and for a hook that closed cleanly.
        if (releasePermission) {
          try {
            releasePermission(effect.requestId, sessionId)
          } catch (err) {
            log.warn(`Failed to release abandoned permission ${effect.requestId}: ${err?.message || err}`)
          }
        }
        break
      case 'refresh_context':
        if (sessionManager) {
          sessionManager.getSessionContext(effect.sessionId || sessionId).then((ctxData) => {
            if (ctxData) broadcastToSession(effect.sessionId || sessionId, { type: 'session_context', ...ctxData })
          }).catch((err) => {
            log.warn(`Failed to refresh session context for ${effect.sessionId || sessionId}: ${err.message} (non-critical, stale context)`)
          })
        }
        break
      case 'push':
        if (pushManager) {
          // #5702 (8d): settle the fire-and-forget send so a failed delivery /
          // dispatch error is logged (named), not silently dropped.
          settlePush(
            pushManager.send(effect.category, effect.title, effect.body, effect.data, effect.channelId),
            `effect: ${effect.category}`,
            log,
          )
        }
        break
      case 'flush_deltas': {
        const sid = effect.sessionId ?? sessionId
        const entries = normalizer.flushSession(sid)
        for (const { sessionId: eSid, messageId, delta, emitMonoMs, thinking } of entries) {
          recordEmitToBroadcast(emitMonoMs)
          // #6818: preserve the thinking flag through the pre-stream_end flush.
          const msg = { type: 'stream_delta', messageId, delta }
          if (thinking) msg.thinking = true
          if (eSid) {
            broadcastToSession(eSid, withServerTs(msg))
          } else {
            broadcast(withServerTs(msg))
          }
        }
        break
      }
      case 'folder_trust_refresh': {
        // A `ready` that found no fresh cached trust state: send the frame when the
        // scan resolves, unless the session is gone by then. Display only.
        const sid = effect.sessionId ?? sessionId
        const entry = sessionManager?.getSession(sid)
        if (entry && broadcastToSession) {
          buildFolderTrustStateMessageForDisplay(sid, entry).then((frame) => {
            if (!frame || !sessionManager.getSession(sid)) return
            noteFolderTrustFrame(sessionManager, frame)
            broadcastToSession(sid, withServerTs(frame))
          }).catch((err) => {
            log.debug(`folder trust refresh failed for ${sid}: ${err?.message || err}`)
          })
        }
        break
      }
      case 'log':
        log.info(effect.message)
        break
    }
  }
}

/** Execute registration descriptors returned by the normalizer */
function executeRegistrations(registrations, sessionId, ctx) {
  if (!registrations) return
  const { permissionSessionMap, questionSessionMap, registerQuestionRoute, registerPermissionRoute } = ctx
  for (const reg of registrations) {
    // #3736: registrations support an explicit action ('set' | 'delete'),
    // defaulting to 'set' for backwards compatibility. The delete action is
    // emitted by EVENT_MAP.permission_resolved so the routing map is pruned
    // on every resolution path (including internal auto-resolves: timeout,
    // aborted, auto_mode, cleared) where no user response ever arrives to
    // trigger the message-handler-level delete. Without this the map grows
    // unbounded until session destroy.
    const action = reg.action ?? 'set'
    if (reg.map === 'permission') {
      if (action === 'delete') {
        permissionSessionMap.delete(reg.key)
      } else {
        const mappedSessionId = reg.value ?? sessionId
        // #4798: prefer the WsServer-provided helper so dispatch also auto-
        // subscribes eligible clients to the permission's session — keeps the
        // settings-handler's subscription guard symmetric with
        // _broadcastToSession's recipient filter. Falls back to a bare Map.set
        // when ctx doesn't carry the helper (legacy unit tests that wire
        // setupForwarding directly without a WsServer).
        if (typeof registerPermissionRoute === 'function') {
          registerPermissionRoute(reg.key, mappedSessionId)
        } else {
          permissionSessionMap.set(reg.key, mappedSessionId)
        }
        // Diagnostic correlation log for #2832 — paired with
        // [session-binding-resend] and [session-binding-reject]. Allows
        // grepping the origin session for any requestId that later gets
        // rejected as SESSION_TOKEN_MISMATCH. Gated at debug level (#2854)
        // to avoid spamming prod logs for sessions with heavy permission
        // traffic (auto/accept-all). Enable with `LOG_LEVEL=debug`.
        log.debug(`[session-binding-create] permission ${reg.key} created (sessionId=${mappedSessionId})`)
      }
    } else if (reg.map === 'question') {
      if (action === 'delete') {
        questionSessionMap.delete(reg.key)
      } else {
        const mappedSessionId = reg.value ?? sessionId
        // #4788 Wave 2: prefer the WsServer-provided helper so dispatch also
        // auto-subscribes eligible clients to the question's session — keeps
        // the input-handler's subscription guard symmetric with
        // _broadcastToSession's recipient filter. Falls back to a bare Map.set
        // when ctx doesn't carry the helper (legacy unit tests that wire
        // setupForwarding directly without a WsServer).
        if (typeof registerQuestionRoute === 'function') {
          registerQuestionRoute(reg.key, mappedSessionId)
        } else {
          questionSessionMap.set(reg.key, mappedSessionId)
        }
      }
    }
  }
}
