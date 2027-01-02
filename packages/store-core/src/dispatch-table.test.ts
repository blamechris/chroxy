import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { formatActiveModelLabel, modelDisplayTarget } from './model-display'
import {
  createDispatchTable,
  runDispatch,
  DISPATCH_TABLE_TYPES,
  type ClientStoreAdapter,
} from './dispatch-table'
import { beginInputDelivery, isDeliveryUncertain, isRefusedNotSent, canRestoreNotSent, restorableNotSentIds, MAX_INPUT_DELIVERY_RECORDS } from './input-delivery'
import { restoreRefusedNotSent, makeThinkingPlaceholder, isOwnArming } from './handlers/outgoing-queue'
import type {
  ChatMessage,
  SessionInfo,
  AgentInfo,
  DevPreview,
  PendingBackgroundShell,
  QueuedSessionMessage,
  Checkpoint,
  McpServer,
} from './types'
import type { PermissionRule } from './handlers'
import {
  clearPendingRestoreNotices,
  settlePendingRestoreNotice,
  QUESTION_NOT_DELIVERED_CODE,
  handleQuestionNotDelivered,
  handleRateLimited,
  markQuestionEnded,
  questionEndedNotice,
  OTHER_OPTION_VALUE,
} from './handlers'
import { selectPermissionModesForProvider, type PermissionModesByProvider } from './permission-modes-by-provider'
// #7420 — the replay window / live-arrival ledger the `user_question` case writes.
import {
  resetReplayReconcile,
  reconcileReplayStart,
  reconcileReplayEnd,
  getReplayWindowDepth,
  wasPromptLiveDuringReplay,
  sweepUnansweredPromptsAtReplayEnd,
} from './replay-reconcile'

// ---------------------------------------------------------------------------
// Fake adapter — a minimal in-memory store that records every mutation a
// dispatch handler makes. Generic over a loose session shape so the table's
// `updateSession` updater type-checks against it.
// ---------------------------------------------------------------------------

interface FakeSession {
  sessionId: string
  messages: ChatMessage[]
  isIdle?: boolean
  activeModel?: string | null
  conversationId?: string | null
  sessionRules?: PermissionRule[]
  // slice 2 reads
  activeAgents?: AgentInfo[]
  pendingBackgroundShells?: PendingBackgroundShell[]
  devPreviews?: DevPreview[]
  // outgoing-message queue (#5937)
  queuedMessages?: QueuedSessionMessage[]
  [k: string]: unknown
}

function makeAdapter(init?: {
  activeSessionId?: string | null
  sessions?: Record<string, FakeSession>
  sessionList?: SessionInfo[]
  /** Seed the flat state (e.g. modelsByProvider). */
  flat?: Record<string, unknown>
  /**
   * When provided, the adapter implements `getCallback` (the app opts into the
   * imperative-callback registry for the #5653 file-ops / git cases). When
   * omitted, the adapter has NO `getCallback`, so those cases DECLINE (the
   * dashboard's behaviour — fall through to the local switch).
   */
  callbacks?: Partial<Record<string, ((payload: unknown) => void) | null>>
  /**
   * When true, the adapter wires the app-only inventory hooks (#5618 Batch 2):
   * `syncSecondaryInventory` (records into `inventorySyncs`) and `mapProviderList`
   * (a marker transform that proves the dispatcher writes the HOOK's output, not
   * the raw payload). When omitted, both hooks are absent — the dashboard's
   * verbatim behaviour (no secondary-store mirror; provider list written as-is).
   */
  inventoryHooks?: boolean
  /**
   * When true, the adapter wires `addServerError` (records into `serverErrors`) —
   * the error-sink for session_restore_failed / session_persist_failed (#5618
   * Batch 3). When omitted, the hook is absent, so those cases DECLINE
   * (`runDispatch` returns false), matching a client that hasn't opted in.
   */
  errorSink?: boolean
  /**
   * When true, the adapter wires `addInfoNotification` (records into
   * `infoNotifications`) — the dashboard's session_stopped info toast. When
   * omitted, the app's behaviour (no toast); session_stopped still OWNS the
   * message and applies its session patch either way.
   */
  infoToast?: boolean
  /**
   * When true, the adapter wires the multi-client accessors (#5618 Batch 4):
   * `getMyClientId` / `getFollowMode` / `switchSession` (records into
   * `switchedSessions`) and `setPrimaryClientId` (records into `primaryClientIds`).
   * When omitted, the accessors are absent, so session_role / client_focus_changed
   * DECLINE (`runDispatch` false). primary_changed never declines.
   */
  multiClient?: boolean
  /** Seed for `getMyClientId` (only when `multiClient`). */
  myClientId?: string | null
  /** Seed for `getFollowMode` (only when `multiClient`). */
  followMode?: boolean
  /**
   * When true, the adapter wires `setCostUpdate` (records into `costUpdates`) —
   * cost_update's app-only flat/cost-store mirror (#5618 Batch 5a). When omitted,
   * cost_update applies only the shared sessionCost patch (the dashboard).
   */
  costMirror?: boolean
  /**
   * When true, the adapter wires `applyRotatedTunnelUrl` (records into
   * `rotatedTunnelUrls`) — tunnel_url_changed / auth_bootstrap (#5618 Batch 5b).
   * When omitted, tunnel_url_changed DECLINES; auth_bootstrap still owns via its
   * shared list writes (the optional-chained tunnel apply is skipped).
   */
  tunnel?: boolean
  /**
   * Seed the flat `checkpoints` list so `checkpoint_created`'s read-modify-write
   * (append) can be observed against a non-empty prior list (#5618 Batch 6).
   */
  checkpoints?: Checkpoint[]
  /**
   * When true, the adapter wires `syncSecondaryCheckpoints` (records into
   * `checkpointSyncs`) — the app's secondary conversation-store mirror for
   * checkpoint_created / checkpoint_list (#5618 Batch 6). When omitted, the hook
   * is absent (the dashboard's behaviour: flat write only, no mirror).
   */
  checkpointMirror?: boolean
  /**
   * When true, the adapter wires `applyServerDefaultProvider` (records into
   * `appliedDefaultProviders`) — the server-resolved-default apply for
   * provider_list / auth_bootstrap (#8151 C3). When omitted, the hook is
   * absent (the optional-chained apply call below is a safe no-op), matching
   * a client that hasn't opted in.
   */
  defaultProviderHook?: boolean
}) {
  const sessions: Record<string, FakeSession> = init?.sessions ?? {}
  let activeSessionId = init?.activeSessionId ?? null
  let sessionList: SessionInfo[] = init?.sessionList ?? []
  const myClientId = init?.myClientId ?? null
  const followMode = init?.followMode ?? false
  const flat: Record<string, unknown> = { ...(init?.flat ?? {}) }
  if (init?.checkpoints) flat.checkpoints = init.checkpoints
  const addedMessages: ChatMessage[] = []
  const notifications: Array<{ sessionId: string; eventType: string; message: string }> = []
  const inventorySyncs: Array<{ kind: string; list: unknown[] }> = []
  const serverErrors: Array<{ message: string; category?: string; sessionId?: string; recoverable?: boolean; errorCode?: string }> = []
  const infoNotifications: string[] = []
  const switchedSessions: string[] = []
  const primaryClientIds: Array<string | null> = []
  const costUpdates: Array<{ totalCost: number | null; budget: number | null }> = []
  const rotatedTunnelUrls: Array<{ url: string; previousUrl: string | null }> = []
  const appliedDefaultProviders: string[] = []
  const checkpointSyncs: Array<
    { kind: 'append'; checkpoint: Checkpoint } | { kind: 'replace'; checkpoints: Checkpoint[] }
  > = []

  const adapter: ClientStoreAdapter<FakeSession> = {
    getActiveSessionId: () => activeSessionId,
    hasSession: (id) => Object.prototype.hasOwnProperty.call(sessions, id),
    updateSession: (id, updater) => {
      const current = sessions[id]
      if (!current) return
      sessions[id] = { ...current, ...updater(current) }
    },
    setState: (patch) => Object.assign(flat, patch),
    updateState: (updater) => Object.assign(flat, updater(flat)),
    addMessage: (m) => addedMessages.push(m),
    // #6449 slice 1 — required by ClientStoreAdapter; this unit test doesn't
    // exercise the terminal-mirror cases, so a no-op satisfies the contract.
    appendTerminalData: () => {},
    alert: () => {},
    getSessions: () => sessionList,
    getCheckpoints: () => (flat.checkpoints as Checkpoint[] | undefined) ?? [],
    getSearchQuery: () => (flat.searchQuery as string | null | undefined) ?? null,
    pushSessionNotification: (sessionId, eventType, message) =>
      notifications.push({ sessionId, eventType, message }),
    switchToRestoredSession: (sessionId: string) => switchedSessions.push(sessionId),
    ...(init?.callbacks
      ? {
          getCallback: ((name: string) =>
            (init.callbacks?.[name] ?? null)) as ClientStoreAdapter<FakeSession>['getCallback'],
        }
      : {}),
    ...(init?.inventoryHooks
      ? {
          syncSecondaryInventory: (kind, list) => inventorySyncs.push({ kind, list }),
          // Marker transform: prepend a sentinel so a test can prove the flat
          // write used the hook's RETURN value, not the raw `providers`. (The
          // contract test models the real app `mapProviderList` filtering.)
          mapProviderList: (providers) => ['__mapped__', ...providers],
        }
      : {}),
    ...(init?.errorSink
      ? { addServerError: (message, opts) => serverErrors.push({ message, ...(opts ?? {}) }) }
      : {}),
    ...(init?.infoToast
      ? { addInfoNotification: (message: string) => infoNotifications.push(message) }
      : {}),
    ...(init?.multiClient
      ? {
          getMyClientId: () => myClientId,
          getFollowMode: () => followMode,
          switchSession: (sessionId: string) => switchedSessions.push(sessionId),
          setPrimaryClientId: (clientId: string | null) => primaryClientIds.push(clientId),
        }
      : {}),
    ...(init?.costMirror
      ? {
          setCostUpdate: (totalCost: number | null, budget: number | null) =>
            costUpdates.push({ totalCost, budget }),
        }
      : {}),
    ...(init?.tunnel
      ? {
          applyRotatedTunnelUrl: (url: string, previousUrl: string | null) =>
            rotatedTunnelUrls.push({ url, previousUrl }),
        }
      : {}),
    ...(init?.checkpointMirror
      ? {
          syncSecondaryCheckpoints: (
            op: { kind: 'append'; checkpoint: Checkpoint } | { kind: 'replace'; checkpoints: Checkpoint[] },
          ) => checkpointSyncs.push(op),
        }
      : {}),
    ...(init?.defaultProviderHook
      ? { applyServerDefaultProvider: (name: string) => appliedDefaultProviders.push(name) }
      : {}),
  }

  return {
    adapter,
    sessions,
    flat,
    addedMessages,
    notifications,
    checkpointSyncs,
    inventorySyncs,
    serverErrors,
    infoNotifications,
    switchedSessions,
    primaryClientIds,
    costUpdates,
    rotatedTunnelUrls,
    appliedDefaultProviders,
    setActive: (id: string | null) => {
      activeSessionId = id
    },
    setSessionList: (l: SessionInfo[]) => {
      sessionList = l
    },
  }
}

const table = createDispatchTable<FakeSession>()

function dispatch(env: ReturnType<typeof makeAdapter>, msg: Record<string, unknown>): boolean {
  return runDispatch(table, msg, env.adapter)
}

describe('shared dispatch table', () => {
  describe('runner mechanics', () => {
    it('returns false (table miss) for an unregistered type so the caller falls through', () => {
      const env = makeAdapter()
      // pong is handled by the heartbeat path (_onPong), never a store-state
      // update, so it is by-design NOT in the shared table: a clean miss, so
      // runDispatch returns false and the caller falls through to its switch.
      // (terminal_output used to be the example here; it migrated INTO the table
      // in #6449 slice 1, so this now uses a still-unregistered type.)
      expect(dispatch(env, { type: 'pong', serverTs: 1 })).toBe(false)
    })

    it('returns false for a non-string type', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 42 } as unknown as Record<string, unknown>)).toBe(false)
    })

    it('returns true and runs the handler on a hit', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 'available_permission_modes', modes: [] })).toBe(true)
    })

    it('does NOT treat inherited Object.prototype keys as registered types', () => {
      const env = makeAdapter()
      // 'toString' / 'constructor' live on Object.prototype but must not match.
      expect(dispatch(env, { type: 'toString' })).toBe(false)
      expect(dispatch(env, { type: 'constructor' })).toBe(false)
    })

    it('DISPATCH_TABLE_TYPES matches the table keys exactly', () => {
      expect([...DISPATCH_TABLE_TYPES].sort()).toEqual(Object.keys(table).sort())
    })
  })

  describe('available_permission_modes', () => {
    it('files the roster under the provider that sent it when the payload parses', () => {
      const env = makeAdapter()
      dispatch(env, {
        type: 'available_permission_modes',
        provider: 'claude-sdk',
        modes: [
          { id: 'default', label: 'Default' },
          { id: 'plan', label: 'Plan', description: 'Plan mode', supported: true, enforcement: 'chroxy' },
          { id: 'auto', label: 'Auto (unavailable)', supported: false, enforcement: 'unsupported' },
        ],
      })
      expect(env.flat.permissionModesByProvider).toEqual({
        'claude-sdk': [
          { id: 'default', label: 'Default' },
          { id: 'plan', label: 'Plan', description: 'Plan mode', supported: true, enforcement: 'chroxy' },
          { id: 'auto', label: 'Auto (unavailable)', supported: false, enforcement: 'unsupported' },
        ],
      })
    })

    it('keeps every OTHER provider\'s roster when one provider\'s arrives (#8224)', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'available_permission_modes', provider: 'claude-tui', modes: [{ id: 'plan', label: 'Plan (unavailable)', supported: false }] })
      dispatch(env, { type: 'available_permission_modes', provider: 'claude-sdk', modes: [{ id: 'plan', label: 'Plan', supported: true }] })
      const byProvider = env.flat.permissionModesByProvider as PermissionModesByProvider
      expect(selectPermissionModesForProvider(byProvider, 'claude-tui')[0]?.supported).toBe(false)
      expect(selectPermissionModesForProvider(byProvider, 'claude-sdk')[0]?.supported).toBe(true)
    })

    it('replaces (never merges) one provider\'s roster', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'available_permission_modes', provider: 'codex', modes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
      dispatch(env, { type: 'available_permission_modes', provider: 'codex', modes: [{ id: 'a', label: 'A' }] })
      expect(selectPermissionModesForProvider(env.flat.permissionModesByProvider as PermissionModesByProvider, 'codex').map((m) => m.id)).toEqual(['a'])
    })

    it('drops malformed support metadata without dropping the mode', () => {
      const env = makeAdapter()
      dispatch(env, {
        type: 'available_permission_modes',
        modes: [{ id: 'future', label: 'Future', supported: 'yes', enforcement: 'invented' }],
      })
      expect(selectPermissionModesForProvider(env.flat.permissionModesByProvider as PermissionModesByProvider, null))
        .toEqual([{ id: 'future', label: 'Future' }])
    })

    it('leaves state untouched when modes is not an array', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'available_permission_modes' })
      expect(env.flat.permissionModesByProvider).toBeUndefined()
    })
  })

  describe('session_updated', () => {
    it('renames the matching session in the list', () => {
      const env = makeAdapter({
        sessionList: [
          { sessionId: 's1', name: 'Old' } as SessionInfo,
          { sessionId: 's2', name: 'Keep' } as SessionInfo,
        ],
      })
      dispatch(env, { type: 'session_updated', sessionId: 's1', name: 'New' })
      expect(env.flat.sessions).toEqual([
        { sessionId: 's1', name: 'New' },
        { sessionId: 's2', name: 'Keep' },
      ])
    })

    it('no-ops (no setState) when name or sessionId is missing', () => {
      const env = makeAdapter({ sessionList: [{ sessionId: 's1', name: 'Old' } as SessionInfo] })
      dispatch(env, { type: 'session_updated', sessionId: 's1' } as unknown as Record<string, unknown>)
      expect(env.flat.sessions).toBeUndefined()
    })
  })

  describe('agent_busy', () => {
    it('flips the explicit target session to non-idle', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], isIdle: true } },
      })
      dispatch(env, { type: 'agent_busy', sessionId: 's1' })
      expect(env.sessions.s1.isIdle).toBe(false)
    })

    it('falls back to the active session when sessionId is absent', () => {
      const env = makeAdapter({
        activeSessionId: 'active',
        sessions: { active: { sessionId: 'active', messages: [], isIdle: true } },
      })
      dispatch(env, { type: 'agent_busy' })
      expect(env.sessions.active.isIdle).toBe(false)
    })

    it('no-ops when the resolved session does not exist locally', () => {
      const env = makeAdapter({ activeSessionId: 'gone' })
      dispatch(env, { type: 'agent_busy' })
      expect(Object.keys(env.sessions)).toHaveLength(0)
    })

    // #8558: claude-tui ends a requested Stop with the quiet `session_stopped`
    // and keeps its PTY, so it sends no `claude_ready` for the next turn (it only
    // sends one on start, respawn and model change). `claude_ready` was the one
    // thing that cleared the "Session stopped." strip, so on the default provider
    // the strip would have stayed up through every later turn. A turn beginning
    // (`agent_busy`, which every provider's `stream_start` is paired with) is the
    // signal each of them emits, so it clears the strip too.
    describe('a new turn clears the "Session stopped." strip (#8558)', () => {
      const stoppedSession = (extra: Record<string, unknown> = {}) => ({
        sessionId: 's1', messages: [], isIdle: true, ...extra,
      })

      it('claude-tui sequence: result -> agent_idle -> session_stopped, then the next turn starts', () => {
        const env = makeAdapter({ sessions: { s1: stoppedSession() } })
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        dispatch(env, { type: 'session_stopped', sessionId: 's1' })
        expect(typeof env.sessions.s1.stoppedAt).toBe('number')
        // Nothing between the Stop and the next send clears it: no claude_ready.
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        expect(typeof env.sessions.s1.stoppedAt).toBe('number')

        dispatch(env, { type: 'agent_busy', sessionId: 's1' })
        expect(env.sessions.s1.stoppedAt).toBeNull()
        expect(env.sessions.s1.stoppedCode).toBeNull()
        expect(env.sessions.s1.isIdle).toBe(false)
      })

      it('clears a stopped marker that carries an exit code too', () => {
        const env = makeAdapter({ sessions: { s1: stoppedSession({ stoppedAt: 1234, stoppedCode: 143 }) } })
        dispatch(env, { type: 'agent_busy', sessionId: 's1' })
        expect(env.sessions.s1.stoppedAt).toBeNull()
        expect(env.sessions.s1.stoppedCode).toBeNull()
      })

      it('only the session whose turn began is cleared', () => {
        const env = makeAdapter({
          sessions: {
            s1: stoppedSession({ stoppedAt: 1234, stoppedCode: 0 }),
            s2: stoppedSession({ sessionId: 's2', stoppedAt: 5678, stoppedCode: 0 }),
          },
        })
        dispatch(env, { type: 'agent_busy', sessionId: 's1' })
        expect(env.sessions.s1.stoppedAt).toBeNull()
        expect(env.sessions.s2.stoppedAt).toBe(5678)
      })

      it('leaves a session that was never stopped without invented fields', () => {
        const env = makeAdapter({ sessions: { s1: stoppedSession() } })
        dispatch(env, { type: 'agent_busy', sessionId: 's1' })
        expect('stoppedAt' in env.sessions.s1).toBe(false)
        expect('stoppedCode' in env.sessions.s1).toBe(false)
      })
    })
  })

  // -------------------------------------------------------------------------
  // #7549 — the MID-REPLAY heal, pinned in the SHARED package.
  //
  // `sendHistoryEntry` fans every replayed `result` out into a synthesized
  // `agent_idle`, and `conversation-handlers.js` emits ONE more for a
  // JSONL-sourced full replay — deliberately BEFORE `history_replay_end`, "so
  // it stays inside the window where the #4466 reasoning holds". A JSONL slice
  // rebuilds as `message` frames that touch no tool state and carries no
  // `result`, so that mid-window frame is the ONLY thing that can clear a
  // zombie tool chip on either client.
  //
  // The client half of that contract had NO pin here. Measured on the mutant
  // #7515 rejected as option (c) — `if (getReplayWindowDepth(targetId) > 0)
  // return` at the top of `dispatchAgentIdle`: the whole store-core suite
  // stayed green (60 files / 2265 tests, exit 0) while the dashboard's own
  // `a mid-replay agent_idle still clears activeTools` went red. `dispatch-table.ts`
  // is where BOTH clients meet, so a replay gate added here also lands on the
  // mobile app — which has no `activeTools` reader at all (its chip is an
  // `!isIdle`-gated `messages[]` walk) and whose other two `isIdle` writers,
  // the `session_list` resync and `session_activity` (#7518), deliberately
  // write `isIdle` ONLY so a routine snapshot cannot wipe the turn-scoped state
  // #7500/#7508 own. A change with that blast radius must not be able to pass
  // the shared package's own suite.
  //
  // Values, not key-sets (#7531): every case below asserts the three fields
  // `handleAgentIdle()` returns, and asserts the zombie was really seeded first
  // so an empty fixture cannot pass them for free.
  // -------------------------------------------------------------------------
  describe('agent_idle — the mid-replay JSONL heal (#7484/#7500/#7549)', () => {
    const zombie = () => ({ toolUseId: 'tu-zombie', tool: 'Bash', input: {}, startedAt: 100 })

    function seeded() {
      return makeAdapter({
        activeSessionId: 's1',
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            isIdle: false,
            streamingMessageId: 'live-1',
            activeTools: [zombie()],
          },
        },
      })
    }

    it.each([
      { type: 'agent_idle', sessionId: 's1' },
      { type: 'session_activity', sessionId: 's1', isBusy: false },
    ])('$type closes an open thinking block when no result arrived (#9822)', (end) => {
      const env = seeded()
      // Already idle locally: the stream still needs closing on an idle resync.
      env.sessions.s1.isIdle = true
      env.sessions.s1.messages = [{ id: 't1', type: 'thinking', content: 'Reasoning', timestamp: 1, thinkingStreaming: true }]
      dispatch(env, end)
      expect(env.sessions.s1.messages[0]).toMatchObject({ content: 'Reasoning', thinkingStreaming: false })
    })

    it('a busy activity ping leaves the thinking stream open (#9822)', () => {
      const env = seeded()
      env.sessions.s1.messages = [{ id: 't1', type: 'thinking', content: 'Reasoning', timestamp: 1, thinkingStreaming: true }]
      dispatch(env, { type: 'session_activity', sessionId: 's1', isBusy: true })
      expect(env.sessions.s1.messages[0].thinkingStreaming).toBe(true)
    })

    /** The full `handleAgentIdle()` patch, asserted by VALUE on every case. */
    function expectHealed(env: ReturnType<typeof makeAdapter>) {
      expect(env.sessions.s1.activeTools).toEqual([])
      expect(env.sessions.s1.isIdle).toBe(true)
      expect(env.sessions.s1.streamingMessageId).toBeNull()
    }

    /** The zombie is genuinely on the session — so a wipe assertion measures a wipe. */
    function expectZombieSeeded(env: ReturnType<typeof makeAdapter>) {
      expect(env.sessions.s1.activeTools).toEqual([zombie()])
      expect(env.sessions.s1.isIdle).toBe(false)
      expect(env.sessions.s1.streamingMessageId).toBe('live-1')
    }

    // The CONTROL for the four window cases below. Without it they read as
    // "agent_idle heals", with no evidence the window was the variable.
    it('heals outside any replay window (control)', () => {
      resetReplayReconcile({ clearCursors: true })
      const env = seeded()
      expectZombieSeeded(env)
      dispatch(env, { type: 'agent_idle', sessionId: 's1' })
      expectHealed(env)
    })

    it('still heals MID-WINDOW on a full-history replay — the #7484 JSONL heal (#7500)', () => {
      resetReplayReconcile({ clearCursors: true })
      const env = seeded()
      reconcileReplayStart('s1', true, env.sessions.s1!.messages)
      expectZombieSeeded(env)
      dispatch(env, { type: 'agent_idle', sessionId: 's1' })
      expectHealed(env)
      // …and it is genuinely still mid-window: the swap has not run yet, which
      // is what "before history_replay_end" means on the wire.
      expect(getReplayWindowDepth('s1')).toBe(1)
      reconcileReplayEnd('s1', env.sessions.s1.messages)
      resetReplayReconcile({ clearCursors: true })
    })

    // The delta reconnect opens a window too (#7420), and the same synthesized
    // frame rides it. What this case UNIQUELY kills is a DELTA-ONLY gate —
    // `getReplayWindowDepth(targetId) > 0 && !isRebuildInProgress(targetId)`:
    // measured, that mutant reds this case and nothing else.
    //
    // Stated the other way round first, and backwards: an `isRebuildInProgress`
    // gate does NOT "pass the case above only". A delta opens no rebuild, so
    // that gate reds the full-replay, depth-2 and active-session cases and
    // leaves THIS one green — measured, 3 red with this case passing. It is what
    // makes the full-replay case above a distinct arm; this case is the converse
    // of it, not a stronger version.
    it('still heals mid-window on a DELTA replay', () => {
      resetReplayReconcile({ clearCursors: true })
      const env = seeded()
      reconcileReplayStart('s1', false, env.sessions.s1!.messages)
      expectZombieSeeded(env)
      dispatch(env, { type: 'agent_idle', sessionId: 's1' })
      expectHealed(env)
      expect(getReplayWindowDepth('s1')).toBe(1)
      reconcileReplayEnd('s1', env.sessions.s1.messages)
      resetReplayReconcile({ clearCursors: true })
    })

    // Two overlapping replays of one session (#7455/#7477) hold the refcount at
    // 2, which is the depth the server's `start start end end` actually
    // produces — a gate keyed on `> 1`, or one the first `end` released, would
    // survive both cases above.
    it('still heals at window depth 2 (overlapping replays, #7455)', () => {
      resetReplayReconcile({ clearCursors: true })
      const env = seeded()
      reconcileReplayStart('s1', true, env.sessions.s1!.messages)
      reconcileReplayStart('s1', true, env.sessions.s1!.messages)
      expect(getReplayWindowDepth('s1')).toBe(2)
      expectZombieSeeded(env)
      dispatch(env, { type: 'agent_idle', sessionId: 's1' })
      expectHealed(env)
      reconcileReplayEnd('s1', env.sessions.s1.messages)
      reconcileReplayEnd('s1', env.sessions.s1.messages)
      resetReplayReconcile({ clearCursors: true })
    })

    // The synthesized heal carries a `sessionId`, but `dispatchAgentIdle`
    // resolves through `resolveSessionId`'s active-session fallback, so that arm
    // needs its own pin inside the window. What this case UNIQUELY kills is a
    // gate on the FALLBACK ARM alone — one that fires only when the frame
    // carried no explicit `sessionId`: measured, that mutant reds this case and
    // nothing else.
    //
    // NOT a gate hoisted ABOVE the resolution, which was the original claim here
    // and is backwards: hoisted, it reads the depth of the frame's OWN
    // `sessionId`, which this frame does not carry — `depth(null)` is 0, the
    // gate never fires, and THIS case stays green while the other three go red
    // (measured, 3 red). The two mutants split the arms in opposite directions,
    // which is why both pins exist.
    it('still heals mid-window when the target comes from the ACTIVE session', () => {
      resetReplayReconcile({ clearCursors: true })
      const env = seeded()
      reconcileReplayStart('s1', true, env.sessions.s1!.messages)
      expectZombieSeeded(env)
      dispatch(env, { type: 'agent_idle' })
      expectHealed(env)
      reconcileReplayEnd('s1', env.sessions.s1.messages)
      resetReplayReconcile({ clearCursors: true })
    })

    // Per-session, like every other window read in this file: s2 replaying must
    // not change what s1's heal does either way.
    it("is not affected by ANOTHER session's open window", () => {
      resetReplayReconcile({ clearCursors: true })
      const env = seeded()
      reconcileReplayStart('s2', true, [])
      expectZombieSeeded(env)
      dispatch(env, { type: 'agent_idle', sessionId: 's1' })
      expectHealed(env)
      reconcileReplayEnd('s2', [])
      resetReplayReconcile({ clearCursors: true })
    })
  })

  describe('rate_limited (#10366)', () => {
    const fallback = 'Rate limited. Please slow down.'
    const cases = [
      [{ retryAfterMs: 1 }, fallback + ' Retry in 1s.'],
      [{ retryAfterMs: 1000 }, fallback + ' Retry in 1s.'],
      [{ retryAfterMs: 1001, message: 'Slow down.' }, 'Slow down. Retry in 2s.'],
      [{ retryAfterMs: 3_599_999 }, fallback + ' Retry in 3600s.'],
      [{ retryAfterMs: 3_600_000 }, fallback + ' Retry in 3600s.'],
      [{ retryAfterMs: 3_600_001, message: 'Please wait.' }, 'Please wait.'],
      [{ retryAfterMs: Number.MAX_VALUE }, fallback],
      [{ retryAfterMs: Infinity }, fallback],
      [{ retryAfterMs: -Infinity }, fallback],
      [{ retryAfterMs: NaN }, fallback],
      [{ retryAfterMs: 0 }, fallback],
      [{ retryAfterMs: -1 }, fallback],
      [{ retryAfterMs: '2000' }, fallback],
      [{ retryAfterMs: null }, fallback],
      [{ message: '  ' }, fallback],
    ] as const

    it.each(cases)('formats the system notice for %o', (fields, content) => {
      expect(handleRateLimited(fields).chatMessage).toMatchObject({ type: 'system', content })
    })

    it.each(cases)('dispatches one active-session notice for %o', (fields, content) => {
      const env = makeAdapter({
        activeSessionId: 's1',
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      expect(dispatch(env, { type: 'rate_limited', ...fields })).toBe(true)
      expect(env.sessions.s1.messages).toMatchObject([{ type: 'system', content }])
      expect(env.addedMessages).toHaveLength(0)
    })

    it('keeps the custom message without an excessive wait when no session is active', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'rate_limited', retryAfterMs: 3_600_001, message: 'Try again later.' })
      expect(env.addedMessages).toMatchObject([{ type: 'system', content: 'Try again later.' }])
    })
  })

  describe('budget_resumed', () => {
    it('appends the system message to the target session', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, { type: 'budget_resumed', sessionId: 's1' })
      expect(env.sessions.s1.messages).toHaveLength(1)
      expect(env.sessions.s1.messages[0]).toMatchObject({
        type: 'system',
        content: 'Cost budget override — session resumed',
      })
      expect(env.addedMessages).toHaveLength(0)
    })

    it('falls back to addMessage when there is no target session', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'budget_resumed' })
      expect(env.addedMessages).toHaveLength(1)
      expect(env.addedMessages[0]).toMatchObject({
        type: 'system',
        content: 'Cost budget override — session resumed',
      })
    })
  })

  describe('user_question (#5618)', () => {
    it('appends the question prompt to the target session and notifies', () => {
      const env = makeAdapter({
        activeSessionId: 'other',
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      const handled = dispatch(env, {
        type: 'user_question',
        sessionId: 's1',
        questions: [{ question: 'Proceed with the deploy?' }],
      })
      expect(handled).toBe(true)
      expect(env.sessions.s1.messages).toHaveLength(1)
      expect(env.sessions.s1.messages[0]).toMatchObject({
        type: 'prompt',
        content: 'Proceed with the deploy?',
      })
      expect(env.addedMessages).toHaveLength(0)
      expect(env.notifications).toEqual([
        { sessionId: 's1', eventType: 'question', message: 'Proceed with the deploy?' },
      ])
    })

    // #7420 — the dispatcher is the last point at which the wire frame is in
    // hand, so it is where "did the replay deliver this, or did it race the
    // replay?" is decided. `historySeq` is stamped on every replayed history
    // entry by `replayHistory` (ws-history.js) and never appears on a live
    // broadcast; the resulting ChatMessages are byte-identical, which is why
    // the verdict has to be recorded here rather than re-derived at replay-end.
    it('records a live question (no historySeq) as a live arrival during the replay window', () => {
      resetReplayReconcile({ clearCursors: true })
      reconcileReplayStart('s1', false, [])
      const env = makeAdapter({
        activeSessionId: 's1',
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, {
        type: 'user_question',
        sessionId: 's1',
        questions: [{ question: 'Which approach?' }],
      })
      const appended = env.sessions.s1.messages[0]
      expect(appended).toBeDefined()
      expect(wasPromptLiveDuringReplay('s1', appended.id)).toBe(true)
      // ...and the replay-end sweep therefore leaves it alone.
      reconcileReplayEnd('s1', [])
      expect(sweepUnansweredPromptsAtReplayEnd('s1', env.sessions.s1.messages)).toBeNull()
      resetReplayReconcile({ clearCursors: true })
    })

    it('does NOT record a question the replay delivered (historySeq present)', () => {
      resetReplayReconcile({ clearCursors: true })
      reconcileReplayStart('s1', false, [])
      const env = makeAdapter({
        activeSessionId: 's1',
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, {
        type: 'user_question',
        sessionId: 's1',
        questions: [{ question: 'Which approach?' }],
        historySeq: 12,
        timestamp: 1_700_000_000_000,
      } as never)
      const appended = env.sessions.s1.messages[0]
      expect(appended).toBeDefined()
      expect(wasPromptLiveDuringReplay('s1', appended.id)).toBe(false)
      // ...so the replay-end sweep stamps it, as it always has.
      reconcileReplayEnd('s1', [])
      const swept = sweepUnansweredPromptsAtReplayEnd('s1', env.sessions.s1.messages)
      expect(swept?.[0]).toMatchObject({ answered: '(resolved)' })
      resetReplayReconcile({ clearCursors: true })
    })

    it('honours a finite wire timestamp on the appended prompt (#4613)', () => {
      const env = makeAdapter({
        activeSessionId: 'other',
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, {
        type: 'user_question',
        sessionId: 's1',
        questions: [{ question: 'Deploy now?' }],
        timestamp: 1_700_000_000_000,
      })
      expect(env.sessions.s1.messages[0]).toMatchObject({
        type: 'prompt',
        content: 'Deploy now?',
        timestamp: 1_700_000_000_000,
      })
    })

    it('falls back to addMessage (global log) and skips notify when no session resolves', () => {
      const env = makeAdapter() // no activeSessionId, no explicit sessionId
      const handled = dispatch(env, {
        type: 'user_question',
        questions: [{ question: 'Anyone there?' }],
      })
      expect(handled).toBe(true)
      expect(env.addedMessages).toHaveLength(1)
      expect(env.addedMessages[0]).toMatchObject({ type: 'prompt', content: 'Anyone there?' })
      // sessionId is null → no per-session notification.
      expect(env.notifications).toHaveLength(0)
    })

    // #7457 — the server re-sends every question a session is still BLOCKED on
    // as a LIVE frame right after each replay's `history_replay_end`
    // (ws-history.js `resendPendingQuestions`). The client already holds the
    // replay's copy, which that same end frame just stamped '(resolved)'. A
    // second bubble would leave the user staring at a resolved pill above an
    // identical live prompt, so a live frame SUPERSEDES the copy it matches —
    // the same in-place, `answered`-clearing merge `handlePermissionRequest`
    // has always done for a re-sent `permission_request` (by `requestId`).
    describe('re-delivery supersedes the copy already held (#7457)', () => {
      const held = (extra: Record<string, unknown> = {}): ChatMessage =>
        ({
          id: 'question-old',
          type: 'prompt',
          content: 'Which approach?',
          toolUseId: 'ask-1',
          timestamp: 1_700_000_000_000,
          options: [],
          questions: [{ question: 'Which approach?', options: [] }],
          ...extra,
        }) as ChatMessage

      it('clears `answered` on the matching prompt instead of appending a duplicate', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ answered: '(resolved)' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0].answered).toBeUndefined()
      })

      // #8470 -- the two more no-answer tokens are non-decisions too: a LIVE
      // re-delivery proves the question is pending again, so it clears them like
      // '(resolved)' and '(interrupted)'. A real decision is still carried across.
      it('a live re-delivery clears the superseded / not-delivered tokens, but not a real answer (#8470)', () => {
        for (const [answered, expected] of [
          ['(superseded)', undefined],
          ['(not delivered)', undefined],
          ['Round', 'Round'],
        ] as const) {
          const env = makeAdapter({
            activeSessionId: 's1',
            sessions: { s1: { sessionId: 's1', messages: [held({ answered })] } },
          })
          dispatch(env, {
            type: 'user_question',
            sessionId: 's1',
            toolUseId: 'ask-1',
            questions: [{ question: 'Which approach?' }],
          })
          expect(env.sessions.s1.messages).toHaveLength(1)
          expect(env.sessions.s1.messages[0].answered).toBe(expected)
        }
      })

      // #9912: the server refuses an answer whose question is still waiting (a
      // `/model` command on claude-cli), sends QUESTION_NOT_DELIVERED, then re-sends
      // the question to the same client. The whole client path: answered on send,
      // ended by the notice, answerable again (options back, no ended notice) after
      // the live re-send.
      it('a card ended by QUESTION_NOT_DELIVERED is answerable again after a live re-send of its question (#9912)', () => {
        const opts = [{ label: 'Round', value: 'Round' }, { label: 'Square', value: 'Square' }]
        const questions = [{ question: 'Which approach?', options: opts }]
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [held({ options: opts, questions, answered: '/model claude-haiku-4-5', answeredAt: 5 })],
            },
          },
        })
        const notice = handleQuestionNotDelivered({ type: 'error', code: QUESTION_NOT_DELIVERED_CODE, toolUseId: 'ask-1', fatal: false })
        expect(notice).toEqual({ toolUseId: 'ask-1' })
        const ended = markQuestionEnded(env.sessions.s1.messages, notice!.toolUseId, 'notDelivered')!
        env.sessions.s1.messages = ended
        expect(questionEndedNotice(ended[0].answered)?.kind).toBe('notDelivered')

        dispatch(env, { type: 'user_question', sessionId: 's1', toolUseId: 'ask-1', questions })
        expect(env.sessions.s1.messages).toHaveLength(1)
        const card = env.sessions.s1.messages[0]
        expect(card.id).toBe('question-old')
        expect(card.answered).toBeUndefined()
        expect(card.answeredAt).toBeUndefined()
        expect(questionEndedNotice(card.answered)).toBeNull()
        // The options, and the Other box (the free-text entry a `/model` answer used).
        expect(card.options?.map((o) => o.value)).toEqual(['Round', 'Square', OTHER_OPTION_VALUE])
        expect(env.notifications).toEqual([])
      })

      it('keeps the held id and timestamp so the prompt does not jump position or age', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ answered: '(resolved)' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        // Length is asserted here too: without it the held copy sits at index 0
        // untouched and this passes for the wrong reason — a duplicate appended
        // BELOW it would satisfy every field this test reads.
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0]).toMatchObject({
          id: 'question-old',
          timestamp: 1_700_000_000_000,
        })
      })

      it('refreshes the question body from the re-sent frame', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ answered: '(resolved)' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach NOW?', options: [{ label: 'A' }] }],
        })
        expect(env.sessions.s1.messages[0]).toMatchObject({ content: 'Which approach NOW?' })
        expect(env.sessions.s1.messages[0].options).toEqual([
          { label: 'A', value: 'A' },
          { label: 'Other', value: '__chroxy_other__' },
        ])
      })

      it('appends when no held prompt carries that toolUseId', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ toolUseId: 'ask-OTHER' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(2)
      })

      it('never supersedes on a toolUseId-less frame — every such prompt would collapse into one', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ id: 'q-a', toolUseId: undefined })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(2)
      })

      // #8336 — this used to pin the opposite ("a REPLAY-delivered frame appends
      // rather than merging into the held copy"). The reason it gave — a full
      // rebuild slices the pre-replay prefix off, so a merge there would lose the
      // prompt — is real, and is now enforced where it belongs: the search is
      // bounded to the view a rebuild KEEPS (`replayDedupCache`), see the
      // prefix test below. Outside a rebuild (a delta replay, the ordinary
      // reconnect) nothing is discarded, and appending a replayed copy of a
      // question the client already holds is the duplicate card #8336 is about.
      it('a REPLAY-delivered frame collapses onto the held copy instead of stacking a second card (#8336)', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held()] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
          historySeq: 12,
        } as never)
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0]).toMatchObject({ id: 'question-old', timestamp: 1_700_000_000_000 })
      })

      it('a replayed copy never clears what the held bubble already carries (#8336)', () => {
        for (const answered of ['Round', '(resolved)']) {
          const env = makeAdapter({
            activeSessionId: 's1',
            sessions: { s1: { sessionId: 's1', messages: [held({ answered })] } },
          })
          dispatch(env, {
            type: 'user_question',
            sessionId: 's1',
            toolUseId: 'ask-1',
            questions: [{ question: 'Which approach?' }],
            historySeq: 12,
          } as never)
          // A replay is history, not a statement that the question is pending
          // again: only the LIVE re-send may revive a '(resolved)' bubble.
          expect(env.sessions.s1.messages[0].answered).toBe(answered)
        }
      })

      // Counterpart of the F2 test below, for the REPLAYED direction: the held
      // copy sits in the pre-baseline prefix of a full rebuild, so the replayed
      // copy must append into the kept tail or the prompt is lost at the swap.
      it('a REPLAY-delivered frame still appends when the held copy is in the discarded prefix (#8336)', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held()] } },
        })
        reconcileReplayStart('s1', true, env.sessions.s1!.messages)
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
          historySeq: 12,
        } as never)
        expect(env.sessions.s1.messages).toHaveLength(2)
        const { swappedMessages } = reconcileReplayEnd('s1', env.sessions.s1.messages)
        expect(swappedMessages).toHaveLength(1)
        expect(swappedMessages?.[0]).toMatchObject({ type: 'prompt', toolUseId: 'ask-1' })
        resetReplayReconcile({ clearCursors: true })
      })

      it('marks a replayed question the server flagged interrupted, and the sweep leaves it (#8336)', () => {
        const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
          historySeq: 12,
          interrupted: true,
        } as never)
        expect(env.sessions.s1.messages[0].answered).toBe('(interrupted)')
        expect(sweepUnansweredPromptsAtReplayEnd('s1', env.sessions.s1.messages as ChatMessage[])).toBeNull()
      })

      // #8470 -- the other verdict the server records on a question.
      it('marks a replayed question the server flagged superseded, and the sweep leaves it (#8470)', () => {
        const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
        dispatch(env, {
          type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }], historySeq: 12, superseded: true,
        } as never)
        expect(env.sessions.s1.messages[0].answered).toBe('(superseded)')
        expect(sweepUnansweredPromptsAtReplayEnd('s1', env.sessions.s1.messages as ChatMessage[])).toBeNull()
      })

      it('a replayed superseded copy marks the card the client already holds as waiting (cursor past the question) (#8470)', () => {
        for (const answered of [undefined, '(resolved)']) {
          const env = makeAdapter({
            activeSessionId: 's1',
            sessions: { s1: { sessionId: 's1', messages: [held(answered === undefined ? {} : { answered })] } },
          })
          dispatch(env, {
            type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
            questions: [{ question: 'Which approach?' }], historySeq: 12, superseded: true,
          } as never)
          expect(env.sessions.s1.messages).toHaveLength(1)
          expect(env.sessions.s1.messages[0].answered).toBe('(superseded)')
        }
      })

      it('a replayed superseded copy never overwrites a real answer, and raises no "question" notification (#8470)', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ answered: 'Round' })] } },
        })
        dispatch(env, {
          type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }], historySeq: 12, superseded: true,
        } as never)
        expect(env.sessions.s1.messages[0].answered).toBe('Round')
        const fresh = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
        dispatch(fresh, {
          type: 'user_question', sessionId: 's1', toolUseId: 'ask-9',
          questions: [{ question: 'Which approach?' }], historySeq: 13, superseded: true,
        } as never)
        expect(fresh.notifications).toEqual([])
      })

      it('only `superseded: true` marks it (#8470)', () => {
        for (const superseded of [false, 'true', 1, null]) {
          const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
          dispatch(env, {
            type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
            questions: [{ question: 'Which approach?' }], historySeq: 12, superseded,
          } as never)
          expect(env.sessions.s1.messages[0].answered).toBeUndefined()
        }
      })

      it('only `interrupted: true` marks it — anything else is an ordinary question (#8336)', () => {
        for (const interrupted of [false, 'true', 1, null]) {
          const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
          dispatch(env, {
            type: 'user_question',
            sessionId: 's1',
            toolUseId: 'ask-1',
            questions: [{ question: 'Which approach?' }],
            historySeq: 12,
            interrupted,
          } as never)
          expect(env.sessions.s1.messages[0].answered).toBeUndefined()
        }
      })

      // Round 3 on #8360: an interrupted question is a correction, not a new
      // question. It must not raise the "has a question" notification for a
      // session the person is not looking at -- neither as the replayed in-place
      // copy nor as the tail copy that collapses onto a card already held.
      it('does not notify "question" for a replayed interrupted question (#8336)', () => {
        const env = makeAdapter({ activeSessionId: 's2', sessions: { s1: { sessionId: 's1', messages: [] }, s2: { sessionId: 's2', messages: [] } } })
        dispatch(env, {
          type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }], historySeq: 12, interrupted: true,
        } as never)
        expect(env.sessions.s1.messages[0].answered).toBe('(interrupted)')
        expect(env.notifications).toEqual([])
      })

      it('does not notify "question" for an interrupted tail copy that collapses onto a held card (#8336)', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({ activeSessionId: 's2', sessions: { s1: { sessionId: 's1', messages: [] }, s2: { sessionId: 's2', messages: [] } } })
        // The card arrives LIVE (the person is told once), then the replay's tail
        // copy delivers the verdict.
        dispatch(env, { type: 'user_question', sessionId: 's1', toolUseId: 'ask-1', questions: [{ question: 'Which approach?' }] } as never)
        expect(env.notifications).toHaveLength(1)
        dispatch(env, {
          type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }], historySeq: 14, interrupted: true,
        } as never)
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0].answered).toBe('(interrupted)')
        expect(env.notifications).toHaveLength(1)
        resetReplayReconcile({ clearCursors: true })
      })

      it('still notifies "question" for an ordinary question, interrupted: false included (#8336)', () => {
        for (const interrupted of [undefined, false]) {
          const env = makeAdapter({ activeSessionId: 's2', sessions: { s1: { sessionId: 's1', messages: [] }, s2: { sessionId: 's2', messages: [] } } })
          dispatch(env, {
            type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
            questions: [{ question: 'Which approach?' }], interrupted,
          } as never)
          expect(env.notifications).toEqual([{ sessionId: 's1', eventType: 'question', message: 'Which approach?' }])
        }
      })

      // Codex round 1 on #8360: identity is the id AND the questions. A full
      // replay is a rebuild of the whole history, so two DIFFERENT questions that
      // share an id must both survive it (before #8336 both appended).
      it('a full replay holding two different questions under one id keeps both (#8336)', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
        reconcileReplayStart('s1', true, env.sessions.s1!.messages)
        dispatch(env, { type: 'user_question', sessionId: 's1', toolUseId: 'ask-1', questions: [{ question: 'First turn?' }], historySeq: 1 } as never)
        dispatch(env, { type: 'user_question', sessionId: 's1', toolUseId: 'ask-1', questions: [{ question: 'Second turn?' }], historySeq: 4 } as never)
        expect(env.sessions.s1.messages.map((m) => m.content)).toEqual(['First turn?', 'Second turn?'])
        resetReplayReconcile({ clearCursors: true })
      })

      it('the same question delivered twice in one full replay still collapses (#8336)', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
        reconcileReplayStart('s1', true, env.sessions.s1!.messages)
        for (const historySeq of [3, 9]) {
          dispatch(env, {
            type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
            questions: [{ question: 'Which approach?' }], historySeq, interrupted: true,
          } as never)
        }
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0].answered).toBe('(interrupted)')
        resetReplayReconcile({ clearCursors: true })
      })

      // Codex round 1 on #8360 (nonblocking): `start -> live Q -> stale replay Q
      // -> end`. The ledger (#7420) says the question arrived live inside this
      // window; a replayed "interrupted" is older evidence and must not take its
      // answer controls away.
      it('a replayed interrupted copy does not mark a question the ledger saw arrive live (#8336)', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
        reconcileReplayStart('s1', false, env.sessions.s1!.messages)
        dispatch(env, { type: 'user_question', sessionId: 's1', toolUseId: 'ask-1', questions: [{ question: 'Which approach?' }] } as never)
        dispatch(env, {
          type: 'user_question', sessionId: 's1', toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }], historySeq: 7, interrupted: true,
        } as never)
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0].answered).toBeUndefined()
        resetReplayReconcile({ clearCursors: true })
      })

      // #7508 F2 — the supersede must never reach into the PRE-BASELINE PREFIX.
      //
      // During a full rebuild `reconcileReplayEnd` swaps in `messages.slice(base)`,
      // so the prefix is about to be discarded. Merging a live re-delivery into a
      // held copy that sits there replaces the append with a write to a message
      // nobody keeps: the prompt is not stamped, not duplicated — it is GONE.
      // That is a regression of #7420's live-racer guarantee, which `main` does
      // not have (there the live frame appends into the tail and survives).
      //
      // The comment on the `!deliveredByReplay` gate argued exactly this hazard
      // and then guarded only the replayed direction — the "comment describes a
      // stronger check than the code performs" shape from
      // docs/false-safety-guards.md. The live direction has the identical hazard.
      it('never merges into the pre-replay prefix a full rebuild is about to discard', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [
                { id: 'm0', type: 'response', content: 'before', timestamp: 1 } as ChatMessage,
                held(),
              ],
            },
          },
        })
        // Full rebuild: baseline = 2, so BOTH held entries are prefix. Read off
        // the fixture rather than mirrored by hand — a literal here keeps
        // passing (resolving to 0) if `held()`'s id ever changes, and silently
        // stops measuring the prefix bound this test exists for.
        reconcileReplayStart('s1', true, env.sessions.s1!.messages)
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        // Appended into the post-baseline tail, not merged into the prefix.
        expect(env.sessions.s1.messages).toHaveLength(3)

        const { swappedMessages } = reconcileReplayEnd('s1', env.sessions.s1.messages)

        // The prompt SURVIVES the swap. Pre-fix this was `[]`.
        expect(swappedMessages).toHaveLength(1)
        expect(swappedMessages?.[0]).toMatchObject({ type: 'prompt', toolUseId: 'ask-1' })
        // ...and the sweep leaves it alone, because the id the ledger recorded is
        // the one that survived.
        expect(sweepUnansweredPromptsAtReplayEnd('s1', swappedMessages as ChatMessage[])).toBeNull()
        resetReplayReconcile({ clearCursors: true })
      })

      // POSITIVE CONTROL for the bound above: a held copy INSIDE the rebuild's
      // tail is still superseded. Without this, the fix could be "never
      // supersede during a rebuild" — which would restore the duplicate bubble
      // #7457 exists to avoid, and every assertion above would still pass.
      it('still supersedes a held copy that is INSIDE the rebuild tail', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [{ id: 'm0', type: 'response', content: 'before', timestamp: 1 } as ChatMessage],
            },
          },
        })
        // baseline = 1: everything appended from here on is the authoritative
        // set. Read off the fixture, not mirrored by hand (see above).
        reconcileReplayStart('s1', true, env.sessions.s1!.messages)
        // The replay delivers the question into the tail...
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
          historySeq: 3,
        } as never)
        expect(env.sessions.s1.messages).toHaveLength(2)
        // ...and the server's re-send supersedes that tail copy rather than
        // appending a second bubble.
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(2)

        // The PREFIX entry is untouched. Without this the supersede could write
        // at the view-relative index (offset dropped) and clobber an unrelated
        // message in the prefix while every assertion below still passed — the
        // swap would hide it, because the prefix is discarded anyway.
        expect(env.sessions.s1.messages[0]).toMatchObject({ id: 'm0', type: 'response' })

        const { swappedMessages } = reconcileReplayEnd('s1', env.sessions.s1.messages)
        expect(swappedMessages).toHaveLength(1)
        expect(swappedMessages?.[0]).toMatchObject({ type: 'prompt', toolUseId: 'ask-1' })
        resetReplayReconcile({ clearCursors: true })
      })

      // Outside a rebuild there is no prefix to protect, so the whole array is
      // searchable — the ordinary delta-replay reconnect, and the case every
      // other test in this block exercises.
      it('searches the whole array when no rebuild is in progress', () => {
        resetReplayReconcile({ clearCursors: true })
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [
                { id: 'm0', type: 'response', content: 'before', timestamp: 1 } as ChatMessage,
                held({ answered: '(resolved)' }),
              ],
            },
          },
        })
        // Delta: no baseline, so the prefix ids are never consulted — still read
        // off the fixture so the three converted call sites in this file stay
        // uniform.
        reconcileReplayStart('s1', false, env.sessions.s1!.messages)
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(2)
        expect(env.sessions.s1.messages[1].answered).toBeUndefined()
        resetReplayReconcile({ clearCursors: true })
      })

      // #7508 F3 — `answered` is a decision TOKEN with exactly one non-decision
      // value (#6222/#6223). A re-delivery may clear the sweep's placeholder —
      // that IS #7457's bug — but must not erase a real decision: a second
      // device can answer AFTER the server's atomic `getPendingQuestions()` read
      // and BEFORE the frame lands, and nothing on the wire un-sticks a revived
      // prompt (the question variant of `permission_resolved` emits no message,
      // only a route-map delete). Clearing only the placeholder fixes #7457 just
      // as completely and makes that race harmless.
      it('does NOT clear a real decision token, only the sweep placeholder', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ answered: 'Option A' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0].answered).toBe('Option A')
      })

      // The ledger must name the id that SURVIVES. A superseded prompt keeps the
      // held id, so recording the (discarded) freshly-minted one would protect
      // nothing and the sweep would re-stamp the very prompt the merge revived.
      it('records the SURVIVING id in the live-arrival ledger when a window is open', () => {
        resetReplayReconcile({ clearCursors: true })
        reconcileReplayStart('s1', false, [])
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: { s1: { sessionId: 's1', messages: [held({ answered: '(resolved)' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(wasPromptLiveDuringReplay('s1', 'question-old')).toBe(true)
        reconcileReplayEnd('s1', [])
        expect(sweepUnansweredPromptsAtReplayEnd('s1', env.sessions.s1.messages)).toBeNull()
        resetReplayReconcile({ clearCursors: true })
      })

      // #7509 F4 -- a delta replay can leave TWO copies of one question (user_question
      // frames bypass isReplayDuplicate). The permission precedent revives every copy
      // carrying the id; reviving only the first left a stale '(resolved)' twin.
      it('revives EVERY held copy carrying the toolUseId, not just the first (#7509 F4)', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [
                held({ id: 'question-a', answered: '(resolved)' }),
                { id: 'sys-1', type: 'system', content: 'between', timestamp: 1 } as ChatMessage,
                held({ id: 'question-b', answered: '(resolved)' }),
              ],
            },
          },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach NOW?' }],
        })
        const msgs = env.sessions.s1.messages
        expect(msgs).toHaveLength(3)
        expect(msgs.map((m) => m.id)).toEqual(['question-a', 'sys-1', 'question-b'])
        expect(msgs[0]).toMatchObject({ content: 'Which approach NOW?' })
        expect(msgs[2]).toMatchObject({ content: 'Which approach NOW?' })
        expect(msgs[0].answered).toBeUndefined()
        expect(msgs[2].answered).toBeUndefined()
      })

      it('records EVERY revived copy in the live-arrival ledger (#7509 F4)', () => {
        resetReplayReconcile({ clearCursors: true })
        reconcileReplayStart('s1', false, [])
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [
                held({ id: 'question-a', answered: '(resolved)' }),
                held({ id: 'question-b', answered: '(resolved)' }),
              ],
            },
          },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(wasPromptLiveDuringReplay('s1', 'question-a')).toBe(true)
        expect(wasPromptLiveDuringReplay('s1', 'question-b')).toBe(true)
        resetReplayReconcile({ clearCursors: true })
      })

      // #7509 F4 -- each copy keeps its OWN real decision; only the placeholder clears.
      it('carries a real answer on one copy while clearing the placeholder on the other (#7509 F4)', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [
                held({ id: 'question-a', answered: 'Round' }),
                held({ id: 'question-b', answered: '(resolved)' }),
              ],
            },
          },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages[0].answered).toBe('Round')
        expect(env.sessions.s1.messages[1].answered).toBeUndefined()
      })

      // #7509 F5 -- both re-delivery paths merge through reviveHeldPrompt, so a field
      // the held copy carries and the re-sent frame does not is KEPT here exactly as
      // the permission path keeps it. Before, this path replaced the whole message
      // with the freshly built one and silently dropped it.
      it('keeps a field the held copy carries that the re-sent frame does not (#7509 F5)', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [held({ answered: '(resolved)', originSessionId: 'origin-1', toolInput: { q: 1 } })],
            },
          },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach NOW?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0]).toMatchObject({
          content: 'Which approach NOW?',
          originSessionId: 'origin-1',
          toolInput: { q: 1 },
        })
      })

      // #7509 N1 -- `answeredAnswers` is keyed by question TEXT. Keeping a real answer
      // across a re-send that REWORDS the questions would leave a map no question
      // matches, and the multi-question chip renders blank labels; the flat
      // `answered` summary is what stays truthful, so only the map is dropped.
      it('drops answeredAnswers when the re-sent frame rewords the questions, keeps the flat answer (#7509 N1)', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [held({ answered: 'A', answeredAt: 42, answeredAnswers: { 'Which approach?': 'A' } })],
            },
          },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach NOW?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.sessions.s1.messages[0].answered).toBe('A')
        expect(env.sessions.s1.messages[0].answeredAnswers).toBeUndefined()
      })

      it('keeps answeredAnswers when the re-sent frame asks the same questions (#7509 N1)', () => {
        const env = makeAdapter({
          activeSessionId: 's1',
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [held({ answered: 'A', answeredAt: 42, answeredAnswers: { 'Which approach?': 'A' } })],
            },
          },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages[0]).toMatchObject({
          answered: 'A',
          answeredAt: 42,
          answeredAnswers: { 'Which approach?': 'A' },
        })
      })

      // #7509 F6 -- a supersede is a correction of a question the person was already
      // told about, so it raises no second notification; an append raises one.
      it('raises no question notification when the dispatch superseded a held prompt (#7509 F6)', () => {
        const env = makeAdapter({
          activeSessionId: 'other',
          sessions: { s1: { sessionId: 's1', messages: [held({ answered: '(resolved)' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.notifications).toEqual([])
      })

      // The replayed twin of the same rule: a replayed copy that collapses onto the
      // bubble already held is not a new question either.
      it('raises no question notification when a REPLAYED copy collapses onto the held prompt (#7509 F6)', () => {
        const env = makeAdapter({
          activeSessionId: 'other',
          sessions: { s1: { sessionId: 's1', messages: [held()] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?', options: [] }],
          historySeq: 7,
        } as never)
        expect(env.sessions.s1.messages).toHaveLength(1)
        expect(env.notifications).toEqual([])
      })

      it('still raises exactly one question notification when it appends (#7509 F6)', () => {
        const env = makeAdapter({
          activeSessionId: 'other',
          sessions: { s1: { sessionId: 's1', messages: [held({ toolUseId: 'ask-OTHER' })] } },
        })
        dispatch(env, {
          type: 'user_question',
          sessionId: 's1',
          toolUseId: 'ask-1',
          questions: [{ question: 'Which approach?' }],
        })
        expect(env.sessions.s1.messages).toHaveLength(2)
        expect(env.notifications).toEqual([
          { sessionId: 's1', eventType: 'question', message: 'Which approach?' },
        ])
      })
    })

    it('is handled (no mutation) when the questions payload is malformed', () => {
      const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } } })
      const handled = dispatch(env, { type: 'user_question', questions: [] })
      // The table OWNS the type (returns true) but the parser rejects it.
      expect(handled).toBe(true)
      expect(env.sessions.s1.messages).toHaveLength(0)
      expect(env.addedMessages).toHaveLength(0)
      expect(env.notifications).toHaveLength(0)
    })
  })

  describe('multi_question_intervention (#5618)', () => {
    it('appends the intervention and a first-time system notice', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } } })
      const handled = dispatch(env, {
        type: 'multi_question_intervention',
        sessionId: 's1',
        toolUseId: 'tu1',
        questionCount: 3,
      })
      expect(handled).toBe(true)
      expect(env.sessions.s1.interventions).toMatchObject([{ kind: 'multi_question', toolUseId: 'tu1', count: 3 }])
      expect(env.sessions.s1.messages).toHaveLength(1)
      expect(env.sessions.s1.messages[0]).toMatchObject({
        type: 'system',
        content: 'chroxy intercepted a multi-question form and asked the agent to break it into single questions.',
      })
    })

    it('dedups a repeat toolUseId — no second intervention, no second notice', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            interventions: [{ kind: 'multi_question', toolUseId: 'tu1', count: 3, timestamp: 1 }],
          } as unknown as FakeSession,
        },
      })
      const handled = dispatch(env, {
        type: 'multi_question_intervention',
        sessionId: 's1',
        toolUseId: 'tu1',
        questionCount: 3,
      })
      expect(handled).toBe(true)
      expect(env.sessions.s1.interventions).toHaveLength(1) // unchanged
      expect(env.sessions.s1.messages).toHaveLength(0) // no repeat notice
    })

    it('is handled (no mutation) on a malformed payload (questionCount < 2)', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } } })
      const handled = dispatch(env, {
        type: 'multi_question_intervention',
        sessionId: 's1',
        toolUseId: 'tu1',
        questionCount: 1,
      })
      expect(handled).toBe(true) // table OWNS the type; the parser rejects the payload
      expect(env.sessions.s1.interventions).toBeUndefined()
      expect(env.sessions.s1.messages).toHaveLength(0)
    })
  })

  describe('slash_commands / agent_list / provider_list (#5618 Batch 2)', () => {
    it('slash_commands replaces the flat list and mirrors into the secondary store (app)', () => {
      const env = makeAdapter({ inventoryHooks: true })
      const handled = dispatch(env, {
        type: 'slash_commands',
        commands: [{ name: '/compact' }, { name: '/clear' }],
      })
      expect(handled).toBe(true)
      expect(env.flat.slashCommands).toEqual([{ name: '/compact' }, { name: '/clear' }])
      expect(env.inventorySyncs).toEqual([
        { kind: 'slashCommands', list: [{ name: '/compact' }, { name: '/clear' }] },
      ])
    })

    it('slash_commands replaces the flat list with NO mirror when the hook is absent (dashboard)', () => {
      const env = makeAdapter()
      const handled = dispatch(env, { type: 'slash_commands', commands: [{ name: '/x' }] })
      expect(handled).toBe(true)
      expect(env.flat.slashCommands).toEqual([{ name: '/x' }])
      expect(env.inventorySyncs).toEqual([])
    })

    it('slash_commands is owned-but-no-op when it targets a non-active session', () => {
      const env = makeAdapter({ activeSessionId: 'active', inventoryHooks: true })
      const handled = dispatch(env, {
        type: 'slash_commands',
        sessionId: 'other',
        commands: [{ name: '/x' }],
      })
      expect(handled).toBe(true)
      expect(env.flat.slashCommands).toBeUndefined()
      expect(env.inventorySyncs).toEqual([])
    })

    it('slash_commands is owned-but-no-op when commands is not an array', () => {
      const env = makeAdapter({ inventoryHooks: true })
      expect(dispatch(env, { type: 'slash_commands' })).toBe(true)
      expect(env.flat.slashCommands).toBeUndefined()
      expect(env.inventorySyncs).toEqual([])
    })

    it('agent_list replaces the flat list and mirrors into the secondary store (app)', () => {
      const env = makeAdapter({ inventoryHooks: true })
      const handled = dispatch(env, {
        type: 'agent_list',
        agents: [{ name: 'reviewer' }],
      })
      expect(handled).toBe(true)
      expect(env.flat.customAgents).toEqual([{ name: 'reviewer' }])
      expect(env.inventorySyncs).toEqual([{ kind: 'customAgents', list: [{ name: 'reviewer' }] }])
    })

    it('agent_list is owned-but-no-op when agents is not an array', () => {
      const env = makeAdapter({ inventoryHooks: true })
      expect(dispatch(env, { type: 'agent_list' })).toBe(true)
      expect(env.flat.customAgents).toBeUndefined()
      expect(env.inventorySyncs).toEqual([])
    })

    it('provider_list writes the payload verbatim when no mapProviderList hook is set (dashboard)', () => {
      const env = makeAdapter()
      const handled = dispatch(env, {
        type: 'provider_list',
        providers: [{ name: 'claude' }, { name: 'gemini' }],
      })
      expect(handled).toBe(true)
      expect(env.flat.availableProviders).toEqual([{ name: 'claude' }, { name: 'gemini' }])
    })

    it('provider_list writes the mapProviderList hook output when present (app)', () => {
      const env = makeAdapter({ inventoryHooks: true })
      const handled = dispatch(env, {
        type: 'provider_list',
        providers: [{ name: 'claude' }],
      })
      expect(handled).toBe(true)
      // The marker proves the dispatcher wrote the HOOK's return value.
      expect(env.flat.availableProviders).toEqual(['__mapped__', { name: 'claude' }])
    })

    it('provider_list is owned-but-no-op when providers is not an array', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 'provider_list' })).toBe(true)
      expect(env.flat.availableProviders).toBeUndefined()
    })

    // #8151 round-2 review (Critical 3c) — dispatchProviderList's
    // applyServerDefaultProvider call was unguarded: deleting it (with the
    // dashboard adapter a no-op either way) left 2445 store-core tests green.
    it('provider_list calls applyServerDefaultProvider with the server value when present', () => {
      const env = makeAdapter({ defaultProviderHook: true })
      dispatch(env, {
        type: 'provider_list',
        providers: [{ name: 'claude' }],
        defaultProvider: 'claude-sdk',
      })
      expect(env.appliedDefaultProviders).toEqual(['claude-sdk'])
    })

    it('provider_list does NOT call applyServerDefaultProvider when defaultProvider is absent or blank', () => {
      const env = makeAdapter({ defaultProviderHook: true })
      dispatch(env, { type: 'provider_list', providers: [{ name: 'claude' }] })
      dispatch(env, { type: 'provider_list', providers: [{ name: 'claude' }], defaultProvider: '' })
      dispatch(env, { type: 'provider_list', providers: [{ name: 'claude' }], defaultProvider: null })
      expect(env.appliedDefaultProviders).toEqual([])
    })
  })

  describe('session_restore_failed / session_persist_failed / session_stopped (#5618 Batch 3)', () => {
    it('preserves the server summary code and synthetic identity (#9956)', () => {
      const env = makeAdapter({ errorSink: true })
      dispatch(env, {
        type: 'session_restore_failed',
        sessionId: 'restore-summary-synthetic',
        name: '27 sessions',
        errorCode: 'RESTORE_FAILURES_SUMMARY',
        errorMessage: 'Their history is kept.',
      })
      expect(env.serverErrors).toEqual([{
        message: 'Failed to restore 27 sessions: Their history is kept.',
        category: 'session',
        recoverable: true,
        sessionId: 'restore-summary-synthetic',
        errorCode: 'RESTORE_FAILURES_SUMMARY',
      }])
    })

    it('session_restore_failed surfaces a structured error when addServerError is wired', () => {
      const env = makeAdapter({ errorSink: true })
      const handled = dispatch(env, {
        type: 'session_restore_failed',
        sessionId: 's1',
        name: 'My Session',
        errorMessage: 'missing API key',
      })
      expect(handled).toBe(true)
      expect(env.serverErrors).toEqual([
        {
          message: 'Failed to restore My Session: missing API key',
          category: 'session',
          sessionId: 's1',
          recoverable: true,
        },
      ])
    })

    it('session_restore_failed DECLINES (runDispatch false) when addServerError is absent', () => {
      const env = makeAdapter() // no error-sink hook (a client that hasn't opted in)
      expect(dispatch(env, { type: 'session_restore_failed', sessionId: 's1' })).toBe(false)
      expect(env.serverErrors).toEqual([])
    })

    it('session_persist_failed surfaces the "not saved" error when addServerError is wired', () => {
      const env = makeAdapter({ errorSink: true })
      const handled = dispatch(env, { type: 'session_persist_failed', sessionId: 's1', name: 'My Session' })
      expect(handled).toBe(true)
      expect(env.serverErrors).toEqual([
        {
          message:
            'Couldn\'t save "My Session" — the change may be lost on restart. Check the daemon\'s disk space and write permissions.',
          category: 'session',
          sessionId: 's1',
          recoverable: true,
        },
      ])
    })

    it('session_persist_failed DECLINES when addServerError is absent', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 'session_persist_failed', sessionId: 's1' })).toBe(false)
      expect(env.serverErrors).toEqual([])
    })

    it('session_stopped sets stoppedCode and fires the info toast (dashboard)', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } }, infoToast: true })
      const handled = dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 143 })
      expect(handled).toBe(true)
      expect(env.sessions.s1.stoppedCode).toBe(143)
      expect(env.infoNotifications).toEqual(['Session stopped. (exit 143)'])
    })

    it('session_stopped applies the patch with NO toast when addInfoNotification is absent (app)', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } } })
      const handled = dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 0 })
      expect(handled).toBe(true)
      expect(env.sessions.s1.stoppedCode).toBe(0)
      expect(env.infoNotifications).toEqual([])
    })

    it('session_stopped uses a bare toast message for a clean (code 0) exit', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } }, infoToast: true })
      dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 0 })
      expect(env.infoNotifications).toEqual(['Session stopped.'])
    })

    it.each([0, 143])('agent exit (%s) closes every open thinking block in only the stopped session (#9822)', (code) => {
      const thinking: ChatMessage = {
        id: 't1', type: 'thinking', content: 'Still reasoning', timestamp: 1, thinkingStreaming: true,
      }
      const response: ChatMessage = { id: 'r1', type: 'response', content: 'Earlier reply', timestamp: 0 }
      const finished: ChatMessage = { ...thinking, id: 't0', thinkingStreaming: false, thinkingDurationMs: 500 }
      const env = makeAdapter({
        activeSessionId: 's2',
        sessions: {
          s1: { sessionId: 's1', messages: [response, finished, thinking, { ...thinking, id: 't2', content: '' }] },
          s2: { sessionId: 's2', messages: [thinking] },
        },
      })

      dispatch(env, { type: 'session_stopped', sessionId: 's1', code })

      expect(env.sessions.s1.messages).toEqual([
        response, finished, { ...thinking, thinkingStreaming: false },
        { ...thinking, id: 't2', content: '', thinkingStreaming: false },
      ])
      expect(env.sessions.s1.messages[0]).toBe(response)
      expect(env.sessions.s1.messages[1]).toBe(finished)
      expect(env.sessions.s2.messages[0]).toBe(thinking)
      expect(thinking.thinkingStreaming).toBe(true)
      const settled = env.sessions.s1.messages
      dispatch(env, { type: 'session_stopped', sessionId: 's1', code })
      expect(env.sessions.s1.messages).toBe(settled)
    })

    it('Stop closes thinking without restoring a retired pending placeholder (#9822)', () => {
      const env = makeAdapter({
        activeSessionId: 's1',
        sessions: {
          s1: {
            sessionId: 's1', streamingMessageId: 'pending', pendingClientMessageId: 'u1',
            inputDeliveries: { u1: { status: 'accepted', disposition: 'dispatched' } },
            messages: [
              { id: 'u1', type: 'user_input', content: 'Continue', timestamp: 0 },
              { id: 't1', type: 'thinking', content: 'Reasoning', timestamp: 1, thinkingStreaming: true },
              makeThinkingPlaceholder(),
            ],
          },
        },
      })

      dispatch(env, { type: 'session_stopped', code: 0 })

      expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['u1', 't1'])
      expect(env.sessions.s1.messages[1]).toMatchObject({ content: 'Reasoning', thinkingStreaming: false })
      expect(env.sessions.s1.streamingMessageId).toBeNull()
      expect(env.sessions.s1.pendingClientMessageId).toBeNull()
    })
  })

  describe('primary_changed / session_role / client_focus_changed (#5618 Batch 4)', () => {
    it('primary_changed sets primaryClientId on the target session + mirrors into the app store', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } }, multiClient: true })
      const handled = dispatch(env, { type: 'primary_changed', sessionId: 's1', clientId: 'c1' })
      expect(handled).toBe(true)
      expect(env.sessions.s1.primaryClientId).toBe('c1')
      expect(env.primaryClientIds).toEqual(['c1']) // setPrimaryClientId mirror
    })

    it('primary_changed writes flat primaryClientId for the default scope, with NO mirror when the hook is absent', () => {
      const env = makeAdapter() // no multiClient → no setPrimaryClientId hook
      const handled = dispatch(env, { type: 'primary_changed', clientId: 'c1' })
      expect(handled).toBe(true)
      expect(env.flat.primaryClientId).toBe('c1')
      expect(env.primaryClientIds).toEqual([])
    })

    it('session_role derives this client\'s role and stores it on the session', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } }, multiClient: true, myClientId: 'c1' })
      const handled = dispatch(env, { type: 'session_role', sessionId: 's1', primaryClientId: 'c2' })
      expect(handled).toBe(true)
      expect(env.sessions.s1.sessionRole).toBe('observer')
      expect(env.sessions.s1.primaryClientId).toBe('c2')
    })

    it('session_role DECLINES (runDispatch false) when getMyClientId is absent', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } } })
      expect(dispatch(env, { type: 'session_role', sessionId: 's1', primaryClientId: 'c2' })).toBe(false)
      expect(env.sessions.s1.sessionRole).toBeUndefined()
    })

    it('client_focus_changed auto-switches under follow mode (another client, local target, not active)', () => {
      const env = makeAdapter({
        sessions: { cur: { sessionId: 'cur', messages: [] }, other: { sessionId: 'other', messages: [] } },
        activeSessionId: 'cur',
        multiClient: true,
        myClientId: 'me',
        followMode: true,
      })
      const handled = dispatch(env, { type: 'client_focus_changed', clientId: 'them', sessionId: 'other' })
      expect(handled).toBe(true)
      expect(env.switchedSessions).toEqual(['other'])
    })

    it('client_focus_changed does NOT switch when follow mode is off / self / non-local / already active', () => {
      const base = {
        sessions: { cur: { sessionId: 'cur', messages: [] }, other: { sessionId: 'other', messages: [] } },
        activeSessionId: 'cur',
        multiClient: true,
        myClientId: 'me',
      }
      const off = makeAdapter({ ...base, followMode: false })
      dispatch(off, { type: 'client_focus_changed', clientId: 'them', sessionId: 'other' })
      expect(off.switchedSessions).toEqual([])

      const self = makeAdapter({ ...base, followMode: true })
      dispatch(self, { type: 'client_focus_changed', clientId: 'me', sessionId: 'other' })
      expect(self.switchedSessions).toEqual([])

      const nonLocal = makeAdapter({ ...base, followMode: true })
      dispatch(nonLocal, { type: 'client_focus_changed', clientId: 'them', sessionId: 'missing' })
      expect(nonLocal.switchedSessions).toEqual([])

      const alreadyActive = makeAdapter({ ...base, followMode: true })
      dispatch(alreadyActive, { type: 'client_focus_changed', clientId: 'them', sessionId: 'cur' })
      expect(alreadyActive.switchedSessions).toEqual([])
    })

    it('client_focus_changed DECLINES when the multi-client accessors are absent', () => {
      const env = makeAdapter({ sessions: { other: { sessionId: 'other', messages: [] } } })
      expect(dispatch(env, { type: 'client_focus_changed', clientId: 'them', sessionId: 'other' })).toBe(false)
      expect(env.switchedSessions).toEqual([])
    })
  })

  describe('available_models / cost_update (#5618 Batch 5a)', () => {
    const modelsMsg = {
      type: 'available_models',
      models: [{ id: 'opus', label: 'Opus', fullId: 'claude-opus-4-8' }],
      defaultModel: 'opus',
      provider: 'claude-tui',
    }

    it('available_models writes the roster under the broadcast provider tag', () => {
      const env = makeAdapter()
      const handled = dispatch(env, modelsMsg)
      expect(handled).toBe(true)
      expect(env.flat.modelsByProvider).toEqual({
        'claude-tui': {
          models: [{ id: 'opus', label: 'Opus', fullId: 'claude-opus-4-8' }],
          defaultModelId: 'opus',
        },
      })
    })

    // #7728 — THE regression. `models_updated` is a machine-wide broadcast tagged
    // with the emitting registry, so with a Claude session and a codex session
    // open, whichever roster arrived last used to own the single slot: the
    // dashboard hid the codex picker and the app offered Claude ids to codex.
    it('a second available_models for another provider leaves BOTH rosters readable', () => {
      const env = makeAdapter()
      dispatch(env, {
        type: 'available_models',
        models: [{ id: 'opus', label: 'Opus', fullId: 'claude-opus-4-8' }],
        defaultModel: 'opus',
        provider: 'claude-sdk',
      })
      dispatch(env, {
        type: 'available_models',
        models: [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5' }],
        defaultModel: 'gpt-5.5',
        provider: 'codex',
      })
      const byProvider = env.flat.modelsByProvider as Record<string, { models: Array<{ id: string }>; defaultModelId: string | null }>
      expect(byProvider['claude-sdk'].models.map((m) => m.id)).toEqual(['opus'])
      expect(byProvider['claude-sdk'].defaultModelId).toBe('opus')
      expect(byProvider.codex.models.map((m) => m.id)).toEqual(['gpt-5.5'])
      expect(byProvider.codex.defaultModelId).toBe('gpt-5.5')
      // And the reverse order, so the assertion is not satisfied by "the last
      // one wins" happening to be the one we looked at.
      const reversed = makeAdapter()
      dispatch(reversed, {
        type: 'available_models',
        models: [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5' }],
        provider: 'codex',
      })
      dispatch(reversed, {
        type: 'available_models',
        models: [{ id: 'opus', label: 'Opus', fullId: 'claude-opus-4-8' }],
        provider: 'claude-sdk',
      })
      expect(Object.keys(reversed.flat.modelsByProvider as object).sort()).toEqual(['claude-sdk', 'codex'])
    })

    it('a second available_models for the SAME provider replaces that roster', () => {
      const env = makeAdapter()
      dispatch(env, {
        type: 'available_models',
        models: [{ id: 'gone', label: 'Gone', fullId: 'gone' }],
        provider: 'codex',
      })
      dispatch(env, {
        type: 'available_models',
        models: [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5' }],
        provider: 'codex',
      })
      const byProvider = env.flat.modelsByProvider as Record<string, { models: Array<{ id: string }> }>
      expect(byProvider.codex.models.map((m) => m.id)).toEqual(['gpt-5.5'])
    })

    it('available_models is owned-but-no-op for a non-array payload (writes nothing at all)', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 'available_models' })).toBe(true)
      expect(env.flat.modelsByProvider).toBeUndefined()
    })

    it('a non-array payload PRESERVES the rosters already stored', () => {
      // The assertion above starts from a fresh adapter, so "preserves" was not
      // what it tested — absence without a control. Seed a real roster first and
      // require it to come back byte-identical.
      const env = makeAdapter()
      dispatch(env, {
        type: 'available_models',
        models: [{ id: 'gpt-5.5', label: 'GPT-5.5', fullId: 'gpt-5.5' }],
        defaultModel: 'gpt-5.5',
        provider: 'codex',
      })
      // The REFERENCE, not a clone: `toEqual` against a JSON copy would pass for
      // a handler that rebuilt an equal-but-new map, losing the referential
      // stability both clients' zustand selectors memoize on (PR #7758 review).
      const before = env.flat.modelsByProvider
      expect(Object.keys(before as object)).toEqual(['codex'])

      expect(dispatch(env, { type: 'available_models' })).toBe(true)
      expect(dispatch(env, { type: 'available_models', models: 'nope', provider: 'codex' })).toBe(true)
      expect(env.flat.modelsByProvider).toBe(before)
    })

    it('cost_update applies the per-session sessionCost patch + app mirror when wired', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } }, costMirror: true })
      const handled = dispatch(env, { type: 'cost_update', sessionId: 's1', sessionCost: 1.23, totalCost: 9.9, budget: 20 })
      expect(handled).toBe(true)
      expect(env.sessions.s1.sessionCost).toBe(1.23)
      expect(env.costUpdates).toEqual([{ totalCost: 9.9, budget: 20 }])
    })

    it('cost_update applies the session patch with NO mirror when setCostUpdate is absent (dashboard)', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } } })
      const handled = dispatch(env, { type: 'cost_update', sessionId: 's1', sessionCost: 1.23, totalCost: 9.9 })
      expect(handled).toBe(true)
      expect(env.sessions.s1.sessionCost).toBe(1.23)
      expect(env.costUpdates).toEqual([])
    })

    it('cost_update falls back to the active session and coerces non-number mirror fields to null', () => {
      const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { sessionId: 's1', messages: [] } }, costMirror: true })
      dispatch(env, { type: 'cost_update', sessionCost: 0.5 })
      expect(env.sessions.s1.sessionCost).toBe(0.5)
      expect(env.costUpdates).toEqual([{ totalCost: null, budget: null }])
    })
  })

  describe('tunnel_url_changed / auth_bootstrap (#5618 Batch 5b)', () => {
    it('tunnel_url_changed applies the rotated URL when the hook is wired', () => {
      const env = makeAdapter({ tunnel: true })
      const handled = dispatch(env, { type: 'tunnel_url_changed', url: 'wss://new.x', previousUrl: 'wss://old.x' })
      expect(handled).toBe(true)
      expect(env.rotatedTunnelUrls).toEqual([{ url: 'wss://new.x', previousUrl: 'wss://old.x' }])
    })

    it('tunnel_url_changed DECLINES (runDispatch false) when applyRotatedTunnelUrl is absent', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 'tunnel_url_changed', url: 'wss://new.x' })).toBe(false)
      expect(env.rotatedTunnelUrls).toEqual([])
    })

    it('tunnel_url_changed is owned-but-no-op for a malformed (non-wss) url', () => {
      const env = makeAdapter({ tunnel: true })
      expect(dispatch(env, { type: 'tunnel_url_changed', url: 'http://nope' })).toBe(true)
      expect(env.rotatedTunnelUrls).toEqual([])
    })

    it('auth_bootstrap applies providers + slash/agents + tunnel (app: mapped + mirrored)', () => {
      const env = makeAdapter({ inventoryHooks: true, tunnel: true })
      const handled = dispatch(env, {
        type: 'auth_bootstrap',
        providers: [{ name: 'claude' }],
        slashCommands: [{ name: '/compact' }],
        agents: [{ name: 'reviewer' }],
        tunnelUrl: 'wss://boot.x',
      })
      expect(handled).toBe(true)
      // app mapProviderList marker proves the hook ran on providers
      expect(env.flat.availableProviders).toEqual(['__mapped__', { name: 'claude' }])
      expect(env.flat.slashCommands).toEqual([{ name: '/compact' }])
      expect(env.flat.customAgents).toEqual([{ name: 'reviewer' }])
      expect(env.inventorySyncs).toEqual([
        { kind: 'slashCommands', list: [{ name: '/compact' }] },
        { kind: 'customAgents', list: [{ name: 'reviewer' }] },
      ])
      expect(env.rotatedTunnelUrls).toEqual([{ url: 'wss://boot.x', previousUrl: null }])
    })

    it('credential confirmation preserves warmed inventories until the catalog bootstrap', () => {
      const env = makeAdapter({ inventoryHooks: true })
      dispatch(env, { type: 'auth_bootstrap', providers: [{ name: 'existing' }], slashCommands: [{ name: '/existing' }], agents: [{ name: 'existing-agent' }] })
      const before = { ...env.flat }
      dispatch(env, { type: 'auth_bootstrap', credentialConfirmation: true, sessionToken: 'fixture-issued' })
      expect(env.flat).toEqual(before)
      dispatch(env, { type: 'auth_bootstrap', providers: [{ name: 'current' }], slashCommands: [], agents: [] })
      expect(env.flat.availableProviders).toEqual(['__mapped__', { name: 'current' }])
    })

    it('auth_bootstrap writes providers verbatim with no mirror when hooks are absent (dashboard)', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'auth_bootstrap', providers: [{ name: 'claude' }], slashCommands: [{ name: '/x' }], agents: [] })
      expect(env.flat.availableProviders).toEqual([{ name: 'claude' }])
      expect(env.flat.slashCommands).toEqual([{ name: '/x' }])
      expect(env.inventorySyncs).toEqual([])
      expect(env.rotatedTunnelUrls).toEqual([])
    })

    it('auth_bootstrap applies providers but SKIPS slash/agents for a stale session burst', () => {
      const env = makeAdapter({ activeSessionId: 'active' })
      dispatch(env, {
        type: 'auth_bootstrap',
        sessionId: 'stale',
        providers: [{ name: 'claude' }],
        slashCommands: [{ name: '/x' }],
        agents: [{ name: 'a' }],
      })
      expect(env.flat.availableProviders).toEqual([{ name: 'claude' }])
      expect(env.flat.slashCommands).toBeUndefined()
      expect(env.flat.customAgents).toBeUndefined()
    })

    // #8151 round-2 review (Critical 3c) — same unguarded gap as
    // provider_list: auth_bootstrap's applyServerDefaultProvider call was
    // deleted in the reviewer's mutant and stayed green.
    it('auth_bootstrap calls applyServerDefaultProvider with the server value when present', () => {
      const env = makeAdapter({ defaultProviderHook: true })
      dispatch(env, {
        type: 'auth_bootstrap',
        providers: [{ name: 'claude' }],
        slashCommands: [],
        agents: [],
        defaultProvider: 'claude-sdk',
      })
      expect(env.appliedDefaultProviders).toEqual(['claude-sdk'])
    })

    it('auth_bootstrap does NOT call applyServerDefaultProvider when defaultProvider is absent or blank', () => {
      const env = makeAdapter({ defaultProviderHook: true })
      dispatch(env, { type: 'auth_bootstrap', providers: [{ name: 'claude' }], slashCommands: [], agents: [] })
      dispatch(env, {
        type: 'auth_bootstrap',
        providers: [{ name: 'claude' }],
        slashCommands: [],
        agents: [],
        defaultProvider: '',
      })
      dispatch(env, {
        type: 'auth_bootstrap',
        providers: [{ name: 'claude' }],
        slashCommands: [],
        agents: [],
        defaultProvider: null,
      })
      expect(env.appliedDefaultProviders).toEqual([])
    })
  })

  describe('budget_resume_ack', () => {
    it('appends a "nothing to resume" note when the session was not paused', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, { type: 'budget_resume_ack', sessionId: 's1', wasPaused: false })
      expect(env.sessions.s1.messages).toHaveLength(1)
      expect(env.sessions.s1.messages[0]).toMatchObject({
        type: 'system',
        content: 'Budget was not paused — nothing to resume',
      })
      expect(env.addedMessages).toHaveLength(0)
    })

    it('is a no-op when the session was actually paused (budget_resumed already noted it)', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, { type: 'budget_resume_ack', sessionId: 's1', wasPaused: true })
      expect(env.sessions.s1.messages).toHaveLength(0)
      expect(env.addedMessages).toHaveLength(0)
    })

    it('falls back to addMessage for the not-paused note when there is no target session', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'budget_resume_ack', wasPaused: false })
      expect(env.addedMessages).toHaveLength(1)
      expect(env.addedMessages[0]).toMatchObject({
        type: 'system',
        content: 'Budget was not paused — nothing to resume',
      })
    })
  })

  describe('conversation_id', () => {
    it('stamps the conversation id onto the explicit session', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, { type: 'conversation_id', sessionId: 's1', conversationId: 'conv-9' })
      expect(env.sessions.s1.conversationId).toBe('conv-9')
    })

    it('does NOT fall back to the active session when sessionId is missing', () => {
      const env = makeAdapter({
        activeSessionId: 'active',
        sessions: { active: { sessionId: 'active', messages: [] } },
      })
      dispatch(env, { type: 'conversation_id', conversationId: 'conv-9' })
      expect(env.sessions.active.conversationId).toBeUndefined()
    })
  })

  describe('permission_rules_updated', () => {
    it('replaces the explicit session rule set', () => {
      const rules = [{ tool: 'Bash', action: 'allow' }]
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], sessionRules: [] } },
      })
      dispatch(env, { type: 'permission_rules_updated', sessionId: 's1', rules })
      expect(env.sessions.s1.sessionRules).toEqual(rules)
    })

    it('falls back to the active session when sessionId is absent', () => {
      const rules = [{ tool: 'Edit', action: 'deny' }]
      const env = makeAdapter({
        activeSessionId: 'active',
        sessions: { active: { sessionId: 'active', messages: [], sessionRules: [] } },
      })
      dispatch(env, { type: 'permission_rules_updated', rules })
      expect(env.sessions.active.sessionRules).toEqual(rules)
    })

    it('defaults to an empty rule set when rules is not an array', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], sessionRules: [{ tool: 'Bash', decision: 'allow' }] } },
      })
      dispatch(env, { type: 'permission_rules_updated', sessionId: 's1' })
      expect(env.sessions.s1.sessionRules).toEqual([])
    })

    // #6771 — durable per-project rules ride on a distinct `persistentRules` field.
    it('writes persistentRules alongside session rules', () => {
      const persistentRules = [{ tool: 'Write', decision: 'allow', persist: 'project' }]
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], sessionRules: [], persistentRules: [] } },
      })
      dispatch(env, { type: 'permission_rules_updated', sessionId: 's1', rules: [], persistentRules })
      expect(env.sessions.s1.persistentRules).toEqual(persistentRules)
      expect(env.sessions.s1.sessionRules).toEqual([])
    })

    it('defaults persistentRules to an empty array when the field is absent (older server)', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], sessionRules: [], persistentRules: [{ tool: 'Read', decision: 'allow' }] } },
      })
      dispatch(env, { type: 'permission_rules_updated', sessionId: 's1', rules: [{ tool: 'Edit', decision: 'allow' }] })
      expect(env.sessions.s1.persistentRules).toEqual([])
    })
  })

  describe('confirm_permission_mode', () => {
    it('stores the pending confirmation with mode + warning', () => {
      const env = makeAdapter()
      dispatch(env, {
        type: 'confirm_permission_mode',
        mode: 'bypassPermissions',
        warning: 'Dangerous',
      })
      expect(env.flat.pendingPermissionConfirm).toEqual({
        mode: 'bypassPermissions',
        warning: 'Dangerous',
      })
    })

    it('defaults the warning when the server omits it', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'confirm_permission_mode', mode: 'plan' })
      expect(env.flat.pendingPermissionConfirm).toEqual({
        mode: 'plan',
        warning: 'Are you sure?',
      })
    })

    it('leaves state untouched when mode is missing', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'confirm_permission_mode' })
      expect(env.flat.pendingPermissionConfirm).toBeUndefined()
    })
  })

  // -------------------------------------------------------------------------
  // Slice 2 (epic #5556) — next batch of byte-identical pure cases
  // -------------------------------------------------------------------------

  describe('agent_spawned', () => {
    it('adds the spawned agent entry to its session', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], activeAgents: [] } },
      })
      dispatch(env, {
        type: 'agent_spawned',
        sessionId: 's1',
        toolUseId: 'tu-1',
        description: 'Search the repo',
        startedAt: 1000,
      })
      expect(env.sessions.s1.activeAgents).toEqual([
        { toolUseId: 'tu-1', description: 'Search the repo', startedAt: 1000 },
      ])
    })

    it('dedupes a repeat spawn for the same toolUseId (same-reference no-op)', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            activeAgents: [{ toolUseId: 'tu-1', description: 'x', startedAt: 1 }],
          },
        },
      })
      dispatch(env, { type: 'agent_spawned', sessionId: 's1', toolUseId: 'tu-1' })
      expect(env.sessions.s1.activeAgents).toHaveLength(1)
    })

    it('no-ops when the session is not present locally', () => {
      const env = makeAdapter({ activeSessionId: 'gone' })
      dispatch(env, { type: 'agent_spawned', toolUseId: 'tu-1' })
      expect(Object.keys(env.sessions)).toHaveLength(0)
    })
  })

  describe('agent_completed', () => {
    it('removes the completed agent entry', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            activeAgents: [
              { toolUseId: 'tu-1', description: 'a', startedAt: 1 },
              { toolUseId: 'tu-2', description: 'b', startedAt: 2 },
            ],
          },
        },
      })
      dispatch(env, { type: 'agent_completed', sessionId: 's1', toolUseId: 'tu-1' })
      expect(env.sessions.s1.activeAgents).toEqual([
        { toolUseId: 'tu-2', description: 'b', startedAt: 2 },
      ])
    })
  })

  describe('agent_event', () => {
    it('appends a child event to the parent Task tool_use bubble', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [
              { type: 'tool_use', toolUseId: 'parent-1' } as unknown as ChatMessage,
            ],
          },
        },
      })
      dispatch(env, {
        type: 'agent_event',
        sessionId: 's1',
        parentToolUseId: 'parent-1',
        eventType: 'tool_start',
        payload: { name: 'Read' },
      })
      const parent = env.sessions.s1.messages[0] as unknown as {
        childAgentEvents?: { type: string; payload: Record<string, unknown> }[]
      }
      expect(parent.childAgentEvents).toEqual([{ type: 'tool_start', payload: { name: 'Read' } }])
    })

    it('same-reference no-op when the parent bubble is not present', () => {
      const original = [
        { type: 'tool_use', toolUseId: 'other' } as unknown as ChatMessage,
      ]
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: original } },
      })
      dispatch(env, {
        type: 'agent_event',
        sessionId: 's1',
        parentToolUseId: 'missing',
        eventType: 'tool_start',
        payload: {},
      })
      // No parent match → builder returns the same array reference → the
      // dispatch wrapper patches nothing, so the slot is untouched.
      expect(env.sessions.s1.messages).toBe(original)
    })

    it('no-ops when the session is not present locally', () => {
      const env = makeAdapter({ activeSessionId: 'gone' })
      dispatch(env, {
        type: 'agent_event',
        parentToolUseId: 'p',
        eventType: 'tool_start',
        payload: {},
      })
      expect(Object.keys(env.sessions)).toHaveLength(0)
    })
  })

  describe('agent_busy and busyReason (#8302)', () => {
    const run = (busyReason: unknown) => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [], isIdle: true, ...(busyReason === undefined ? {} : { busyReason }) } } })
      dispatch(env, { type: 'agent_busy', sessionId: 's1' })
      return env.sessions.s1
    }
    it('a turn starting turns "background-shells" into "turn"', () => {
      const ss = run('background-shells')
      expect(ss.busyReason).toBe('turn')
      expect(ss.isIdle).toBe(false)
    })
    it('and a positive null (idle snapshot) into "turn"', () => {
      expect(run(null).busyReason).toBe('turn')
    })
    it('leaves "turn" as it is and never invents a reason the server did not send', () => {
      expect(run('turn').busyReason).toBe('turn')
      const ss = run(undefined)
      expect(ss.isIdle).toBe(false)
      expect(ss.busyReason).toBeUndefined()
    })
  })

  describe('background_work_changed', () => {
    it('replaces the pending-background-shells snapshot for the session', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], pendingBackgroundShells: [] } },
      })
      dispatch(env, {
        type: 'background_work_changed',
        sessionId: 's1',
        pending: [{ shellId: 'sh-1', command: 'npm test', startedAt: 1000 }],
      })
      expect(env.sessions.s1.pendingBackgroundShells).toEqual([
        { shellId: 'sh-1', command: 'npm test', startedAt: 1000 },
      ])
    })

    // #8302 — the message now also carries WHY the session is busy.
    describe('busyReason + backgroundShellCount (#8302)', () => {
      const base = () => makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], pendingBackgroundShells: [] } },
      })

      it('stores the reason and the tracker count beside the pending list', () => {
        const env = base()
        dispatch(env, {
          type: 'background_work_changed', sessionId: 's1',
          pending: [{ shellId: 'sh-1', command: 'npm test', startedAt: 1000 }],
          busyReason: 'background-shells', backgroundShellCount: 1,
        })
        expect(env.sessions.s1.busyReason).toBe('background-shells')
        expect(env.sessions.s1.backgroundShellCount).toBe(1)
        expect(env.sessions.s1.pendingBackgroundShells).toHaveLength(1)
      })

      it('lands a reason-only change when pending is unchanged (an advisory-quiesced shell hides from the list)', () => {
        const env = base()
        dispatch(env, {
          type: 'background_work_changed', sessionId: 's1', pending: [],
          busyReason: 'background-shells', backgroundShellCount: 2,
        })
        expect(env.sessions.s1.pendingBackgroundShells).toEqual([])
        expect(env.sessions.s1.busyReason).toBe('background-shells')
        expect(env.sessions.s1.backgroundShellCount).toBe(2)
      })

      it('applies the positive null ("not busy") — it is a value, not an absence', () => {
        const env = makeAdapter({
          sessions: { s1: { sessionId: 's1', messages: [], pendingBackgroundShells: [], busyReason: 'background-shells', backgroundShellCount: 1 } },
        })
        dispatch(env, { type: 'background_work_changed', sessionId: 's1', pending: [], busyReason: null, backgroundShellCount: 0 })
        expect(env.sessions.s1.busyReason).toBeNull()
        expect(env.sessions.s1.backgroundShellCount).toBe(0)
      })

      it('leaves the stored reason alone when the message omits it (an older server)', () => {
        const env = makeAdapter({
          sessions: { s1: { sessionId: 's1', messages: [], pendingBackgroundShells: [], busyReason: 'background-shells', backgroundShellCount: 3 } },
        })
        dispatch(env, { type: 'background_work_changed', sessionId: 's1', pending: [{ shellId: 'a', command: 'c', startedAt: 1 }] })
        expect(env.sessions.s1.busyReason).toBe('background-shells')
        expect(env.sessions.s1.backgroundShellCount).toBe(3)
      })

      it('drops an unknown reason or a malformed count instead of storing it', () => {
        const env = base()
        dispatch(env, {
          type: 'background_work_changed', sessionId: 's1', pending: [],
          busyReason: 'banana', backgroundShellCount: -4,
        })
        expect(env.sessions.s1.busyReason).toBeUndefined()
        expect(env.sessions.s1.backgroundShellCount).toBeUndefined()
      })
    })
  })

  describe('message_queued / message_dequeued (#5937)', () => {
    it('#9069: interrupted dequeues coalesce into ONE "Not sent" notice; cancelled/flush add none', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1', messages: [],
            queuedMessages: [
              { clientMessageId: 'a', text: 'first', queuedAt: 1, status: 'confirmed' },
              { clientMessageId: 'b', text: 'second', queuedAt: 2, status: 'confirmed' },
              { clientMessageId: 'c', text: 'third', queuedAt: 3, status: 'confirmed' },
            ],
          },
        },
      })
      dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'c', queueLength: 2, reason: 'cancelled' })
      dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'a', queueLength: 1, reason: 'interrupted' })
      dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'b', queueLength: 0, reason: 'interrupted' })
      const msgs = env.sessions.s1.messages as Array<{ content: string; type: string }>
      expect(msgs).toHaveLength(1)
      expect(msgs[0]!.type).toBe('system')
      expect(msgs[0]!.content).toBe('Not sent \u2014 Stop discarded 2 queued messages: \u201cfirst\u201d, \u201csecond\u201d')
    })

    describe('outgoing_queue_snapshot (#9734)', () => {
      const conf = (id: string, text: string) => ({ clientMessageId: id, text, queuedAt: 1, status: 'confirmed' as const })
      const pend = (id: string, text: string) => ({ clientMessageId: id, text, queuedAt: 2, status: 'pending' as const })
      const snap = (queued: string[], recentlyDequeued: Array<{ clientMessageId: string; reason: string }> = []) => ({
        type: 'outgoing_queue_snapshot', sessionId: 's1', queuedClientMessageIds: queued, queueLength: queued.length, recentlyDequeued,
      })
      const env1 = (queuedMessages: unknown[], messages: unknown[] = []) =>
        makeAdapter({ sessions: { s1: { sessionId: 's1', messages, queuedMessages } } as never })
      const notice = (env: ReturnType<typeof makeAdapter>) =>
        (env.sessions.s1.messages as Array<{ id: string; content: string }>).filter((m) => m.id.startsWith('queue-discarded-'))
      beforeEach(() => { resetReplayReconcile({ clearCursors: true }) })

      it('is routed by the shared table', () => {
        expect(dispatch(env1([]), snap([]))).toBe(true)
      })

      it('a confirmed follow-up the server no longer holds, recorded as interrupted, gives the Stop notice and loses its badge', () => {
        const env = env1([conf('a', 'first follow-up')])
        dispatch(env, snap([], [{ clientMessageId: 'a', reason: 'interrupted' }]))
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(notice(env).map((n) => n.content)).toEqual(['Not sent \u2014 Stop discarded 1 queued message: \u201cfirst follow-up\u201d'])
      })

      it('the same outcome as the live message_dequeued with that reason', () => {
        const live = env1([conf('a', 'first follow-up')])
        dispatch(live, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'a', queueLength: 0, reason: 'interrupted' })
        const viaSnapshot = env1([conf('a', 'first follow-up')])
        dispatch(viaSnapshot, snap([], [{ clientMessageId: 'a', reason: 'interrupted' }]))
        expect(viaSnapshot.sessions.s1.queuedMessages).toEqual(live.sessions.s1.queuedMessages)
        expect(notice(viaSnapshot).map((n) => n.content)).toEqual(notice(live).map((n) => n.content))
      })

      it('flush and cancelled leave the queue with no notice', () => {
        const env = env1([conf('a', 'one'), conf('b', 'two')])
        dispatch(env, snap([], [{ clientMessageId: 'a', reason: 'flush' }, { clientMessageId: 'b', reason: 'cancelled' }]))
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(notice(env)).toHaveLength(0)
      })

      it('a follow-up the server still holds keeps its badge, untouched', () => {
        const kept = conf('a', 'still queued')
        const env = env1([kept])
        dispatch(env, snap(['a']))
        expect(env.sessions.s1.queuedMessages).toEqual([kept])
        expect(notice(env)).toHaveLength(0)
      })

      it('two follow-ups, one discarded and one still queued', () => {
        const env = env1([conf('a', 'gone'), conf('b', 'kept')])
        dispatch(env, snap(['b'], [{ clientMessageId: 'a', reason: 'interrupted' }]))
        expect((env.sessions.s1.queuedMessages as Array<{ clientMessageId: string }>).map((m) => m.clientMessageId)).toEqual(['b'])
        expect(notice(env).map((n) => n.content)).toEqual(['Not sent \u2014 Stop discarded 1 queued message: \u201cgone\u201d'])
      })

      it('two discarded follow-ups share one notice, as a Stop does while connected', () => {
        const env = env1([conf('a', 'one'), conf('b', 'two')])
        dispatch(env, snap([], [{ clientMessageId: 'a', reason: 'interrupted' }, { clientMessageId: 'b', reason: 'interrupted' }]))
        expect(notice(env).map((n) => n.content)).toEqual(['Not sent \u2014 Stop discarded 2 queued messages: \u201cone\u201d, \u201ctwo\u201d'])
      })

      const snapC = (queued: string[], recentlyDequeued: Array<{ clientMessageId: string; reason: string }>) =>
        snap(queued, recentlyDequeued)

      // The daemon knows nothing about the entry (it restarted, or the record rolled
      // over): it may have run while the page was away, so it leaves with no notice.
      it('not in the record at all: it may have run, so it leaves quietly with no notice', () => {
        const env = env1([conf('a', 'maybe ran')], [{ id: 'a', type: 'user_input', content: 'maybe ran' }])
        dispatch(env, snapC([], []))
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(notice(env)).toHaveLength(0)
        expect((env.sessions.s1.messages as Array<{ id: string }>).filter((m) => m.id === 'a')).toHaveLength(1)
      })

      it('a stale completeness flag from another daemon version changes nothing', () => {
        const env = env1([conf('a', 'maybe ran')])
        dispatch(env, { ...snap([], []), recentlyDequeuedComplete: true })
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(notice(env)).toHaveLength(0)
      })

      it('a pending follow-up with a recorded exit leaves exactly as a confirmed one does (the ack was lost)', () => {
        const env = env1([pend('p', 'ack lost')])
        dispatch(env, snapC([], [{ clientMessageId: 'p', reason: 'interrupted' }]))
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(notice(env).map((n) => n.content)).toEqual(['Not sent \u2014 Stop discarded 1 queued message: \u201cack lost\u201d'])
        const flushed = env1([pend('p', 'ack lost')])
        dispatch(flushed, snapC([], [{ clientMessageId: 'p', reason: 'flush' }]))
        expect(flushed.sessions.s1.queuedMessages).toEqual([])
        expect(notice(flushed)).toHaveLength(0)
      })

      it('a pending follow-up with no record is left to the send path', () => {
        const p = pend('p', 'maybe never arrived')
        {
          const env = env1([p])
          dispatch(env, snapC([], []))
          expect(env.sessions.s1.queuedMessages).toEqual([p])
          expect(notice(env)).toHaveLength(0)
        }
      })

      it('a pending follow-up the server lists becomes confirmed', () => {
        const env = env1([pend('p', 'ack lost'), conf('c', 'already confirmed')])
        dispatch(env, snapC(['p', 'c'], []))
        expect(env.sessions.s1.queuedMessages).toEqual([
          { clientMessageId: 'p', text: 'ack lost', queuedAt: 2, status: 'confirmed' },
          conf('c', 'already confirmed'),
        ])
      })

      it('a reconnect with nothing queued changes nothing (same references)', () => {
        const env = env1([])
        const before = JSON.stringify(env.sessions.s1)
        dispatch(env, snap([]))
        expect(JSON.stringify(env.sessions.s1)).toBe(before)
      })

      it('a frame arriving during a replay window changes nothing', () => {
        const env = env1([conf('a', 'one')])
        reconcileReplayStart('s1', true, env.sessions.s1!.messages)
        dispatch(env, snap([], [{ clientMessageId: 'a', reason: 'interrupted' }]))
        expect((env.sessions.s1.queuedMessages as unknown[]).length).toBe(1)
        expect(notice(env)).toHaveLength(0)
        reconcileReplayEnd('s1', env.sessions.s1.messages)
        resetReplayReconcile({ clearCursors: true })
      })

      it('a malformed frame changes nothing', () => {
        const env = env1([conf('a', 'one')])
        dispatch(env, { type: 'outgoing_queue_snapshot', sessionId: 's1' })
        expect((env.sessions.s1.queuedMessages as unknown[]).length).toBe(1)
      })

      it('another session is untouched', () => {
        const env = makeAdapter({ sessions: {
          s1: { sessionId: 's1', messages: [], queuedMessages: [conf('a', 'one')] },
          s2: { sessionId: 's2', messages: [], queuedMessages: [conf('b', 'two')] },
        } as never })
        dispatch(env, snap([], [{ clientMessageId: 'a', reason: 'flush' }]))
        expect((env.sessions.s2.queuedMessages as unknown[]).length).toBe(1)
      })
    })

    describe('#9069 notice coalescing + stash', () => {
      const q = (id: string, text: string) => ({ clientMessageId: id, text, queuedAt: 1, status: 'confirmed' as const })
      const deq = (env: ReturnType<typeof makeAdapter>, id: string | undefined) =>
        dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: id, reason: 'interrupted' } as never)
      const notices = (env: ReturnType<typeof makeAdapter>) =>
        (env.sessions.s1.messages as Array<{ id: string; content: string }>).filter((m) => m.id.startsWith('queue-discarded-'))
      beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
      afterEach(() => { vi.useRealTimers() })

      it('two Stops separated by a new user message give two notices', () => {
        const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [], queuedMessages: [q('a', 'one')] } } })
        deq(env, 'a')
        env.sessions.s1.messages = [...(env.sessions.s1.messages as unknown[]), { id: 'u2', type: 'user_input', content: 'again', timestamp: 1 }] as never
        env.sessions.s1.queuedMessages = [q('b', 'two')]
        vi.advanceTimersByTime(1000)
        deq(env, 'b')
        expect(notices(env).map((n) => n.content)).toEqual([
          'Not sent \u2014 Stop discarded 1 queued message: \u201cone\u201d',
          'Not sent \u2014 Stop discarded 1 queued message: \u201ctwo\u201d',
        ])
      })

      it('one Stop whose frames arrive 3 s apart over 8 s stays ONE notice (sliding window)', () => {
        const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [], queuedMessages: [q('a', 'one'), q('b', 'two'), q('c', 'three')] } } })
        deq(env, 'a'); vi.advanceTimersByTime(3000)
        deq(env, 'b'); vi.advanceTimersByTime(3000)
        deq(env, 'c')
        expect(notices(env)).toHaveLength(1)
        expect(notices(env)[0]!.content).toBe('Not sent \u2014 Stop discarded 3 queued messages: \u201cone\u201d, \u201ctwo\u201d, \u201cthree\u201d')
      })

      it('a gap longer than the window starts a new notice', () => {
        const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [], queuedMessages: [q('a', 'one'), q('b', 'two')] } } })
        deq(env, 'a'); vi.advanceTimersByTime(6000)
        deq(env, 'b')
        expect(notices(env)).toHaveLength(2)
      })

      it('a duplicate frame is a no-op', () => {
        const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [], queuedMessages: [q('a', 'one')] } } })
        deq(env, 'a')
        const before = env.sessions.s1.messages
        deq(env, 'a')
        expect(notices(env)).toHaveLength(1)
        expect(notices(env)[0]!.content).toContain('discarded 1 queued message:')
        expect(env.sessions.s1.messages).toEqual(before)
      })

      it('an id-less dequeue never consumes the stash: it reads (text unavailable)', () => {
        const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [], queuedMessages: [], interruptedQueued: [q('a', 'kept')] } } })
        deq(env, undefined)
        expect(notices(env)[0]!.content).toBe('Not sent \u2014 Stop discarded 1 queued message: \u201c(text unavailable)\u201d')
        expect(env.sessions.s1.interruptedQueued).toHaveLength(1)
      })

      it('an attachment-only message shows as (attachment)', () => {
        const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [], queuedMessages: [q('a', '')] } } })
        deq(env, 'a')
        expect(notices(env)[0]!.content).toContain('\u201c(attachment)\u201d')
      })
    })

    it('#9069: names a locally-cleared entry from the stash and spends it', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1', messages: [], queuedMessages: [],
            interruptedQueued: [{ clientMessageId: 'a', text: 'gone', queuedAt: 1, status: 'confirmed' }],
          },
        },
      })
      dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'a', queueLength: 0, reason: 'interrupted' })
      expect((env.sessions.s1.messages as Array<{ content: string }>)[0]!.content)
        .toBe('Not sent \u2014 Stop discarded 1 queued message: \u201cgone\u201d')
      expect(env.sessions.s1.interruptedQueued).toEqual([])
    })

    describe('a queued send turned away before it ran keeps its text (#10088)', () => {
      const bubble = { id: 'b', type: 'user_input', content: 'the unsent text', timestamp: 1 }
      const env0 = (queuedMessages: unknown[] = []) => makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [bubble], queuedMessages, inputDeliveries: {} } } as never,
      })
      const ack = (env: ReturnType<typeof makeAdapter>, status: string, delivery: string, retrySafe = false) =>
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'b', status, delivery, retrySafe, dedupScope: 'process' })
      const bubbles = (env: ReturnType<typeof makeAdapter>) => env.sessions.s1.messages as Array<{ id: string; notSent?: string }>
      const rec = (env: ReturnType<typeof makeAdapter>) => (env.sessions.s1.inputDeliveries as Record<string, any>).b

      it('queued, then a retry-safe rejection: the bubble stays, marked not sent', () => {
        const env = env0()
        ack(env, 'queued', 'queued')
        ack(env, 'rejected', 'not_dispatched', true)
        expect(bubbles(env)).toHaveLength(1)
        expect(bubbles(env)[0]!.notSent).toBe('refused')
        expect(isRefusedNotSent(rec(env))).toBe(true)
      })

      it('queued, then duplicate/queued, then a rejection: the same', () => {
        const env = env0()
        ack(env, 'queued', 'queued')
        ack(env, 'duplicate', 'queued')
        ack(env, 'rejected', 'not_dispatched', true)
        expect(bubbles(env)[0]!.notSent).toBe('refused')
      })

      it('queued, then accepted: nothing is marked, and a stray later rejection is not for a held entry', () => {
        const env = env0()
        ack(env, 'queued', 'queued')
        ack(env, 'accepted', 'dispatch_started')
        expect(bubbles(env)[0]!.notSent).toBeUndefined()
        expect(isRefusedNotSent(rec(env))).toBe(false)
      })

      it('a rejection naming an id the daemon still holds queued changes nothing', () => {
        const env = env0([{ clientMessageId: 'b', text: 'the unsent text', queuedAt: 1, status: 'confirmed' }])
        ack(env, 'queued', 'queued')
        ack(env, 'rejected', 'not_dispatched', true)
        expect(bubbles(env)).toHaveLength(1)
        expect(bubbles(env)[0]!.notSent).toBeUndefined()
        expect((env.sessions.s1.queuedMessages as unknown[])).toHaveLength(1)
      })

      it('a rejection naming a still-queued id is ignored for state, so a later replay does not mark it', () => {
        const env = env0([{ clientMessageId: 'b', text: 'the unsent text', queuedAt: 1, status: 'confirmed' }])
        ack(env, 'queued', 'queued')
        ack(env, 'rejected', 'not_dispatched', true)
        expect(rec(env).status).toBe('queued')
        expect(canRestoreNotSent(rec(env))).toBe(false)
        // a history replay re-applies "not sent" from the delivery records
        const replayed = restoreRefusedNotSent(env.sessions.s1.messages as never, env.sessions.s1.messages as never, env.sessions.s1.inputDeliveries as never)
        expect((replayed as Array<{ id: string; notSent?: string }>)[0]!.notSent).toBeUndefined()
      })

      it('B queued, then its record evicted, then the flagged retry-safe rejection: the bubble is kept and B is restorable', () => {
        const env = env0()
        ack(env, 'queued', 'queued')
        for (let i = 0; i < 130; i++) {
          dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: `other-${i}`, status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process' })
        }
        expect(rec(env)).toBeUndefined()
        dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'b', queueLength: 0, reason: 'cancelled', notSentReason: 'refused' })
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'b', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, afterQueued: true, dedupScope: 'process' })
        expect(bubbles(env)).toHaveLength(1)
        expect(bubbles(env)[0]!.notSent).toBe('refused')
        expect(rec(env)).toMatchObject({ status: 'rejected', retrySafe: true, wasQueued: true })
        expect(restorableNotSentIds(env.sessions.s1.inputDeliveries as never).has('b')).toBe(true)
      })

      it('a retry-safe rejection without afterQueued and with no prior record still removes the bubble', () => {
        const env = env0()
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'b', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, dedupScope: 'process' })
        expect(bubbles(env)).toHaveLength(0)
      })

      it('message_queued with no queued ack, then a retry-safe rejection: the confirmed entry and bubble stay (#10101)', () => {
        const env = env0()
        dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'b', text: 'the unsent text', queueLength: 1 })
        expect(env.sessions.s1.queuedMessages).toMatchObject([{ clientMessageId: 'b', status: 'confirmed' }])
        ack(env, 'rejected', 'not_dispatched', true)
        expect(env.sessions.s1.queuedMessages).toMatchObject([{ clientMessageId: 'b', status: 'confirmed' }])
        expect(bubbles(env)).toHaveLength(1)
        expect(bubbles(env)[0]!.notSent).toBeUndefined()
        // ignored for state, so a later replay cannot mark it
        expect(canRestoreNotSent(rec(env))).toBe(false)
      })

      it('a pending entry (the client guess) with a retry-safe rejection and no queued history is still removed (#10101)', () => {
        const env = env0([{ clientMessageId: 'b', text: 'the unsent text', queuedAt: 1, status: 'pending' }])
        ack(env, 'rejected', 'not_dispatched', true)
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(bubbles(env)).toHaveLength(0)
      })

      it('a queued /model refused at flush: frames in the server order (queued entry, queued ack, dequeue cancelled/refused, rejection) leave a marked, restorable bubble', () => {
        const env = env0()
        dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'b', text: 'the unsent text', queueLength: 1 })
        ack(env, 'queued', 'queued')
        expect((env.sessions.s1.queuedMessages as unknown[]).length).toBe(1)
        dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'b', queueLength: 0, reason: 'cancelled', notSentReason: 'refused' })
        ack(env, 'rejected', 'not_dispatched', true)
        expect(bubbles(env)).toHaveLength(1)
        expect(bubbles(env)[0]!.notSent).toBe('refused')
        expect(rec(env)).toMatchObject({ status: 'rejected', retrySafe: true, wasQueued: true })
        expect(restorableNotSentIds(env.sessions.s1.inputDeliveries as never).has('b')).toBe(true)
      })

      it('queued, then an afterQueued rejection that is NOT retry-safe: the bubble is marked not sent, with no Edit (#10095)', () => {
        const env = env0()
        ack(env, 'queued', 'queued')
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'b', status: 'rejected', delivery: 'not_dispatched', retrySafe: false, afterQueued: true, reason: 'connection_not_authorized', dedupScope: 'process' })
        expect(bubbles(env)).toHaveLength(1)
        expect(bubbles(env)[0]!.notSent).toBe('refused')
        expect(isRefusedNotSent(rec(env))).toBe(true)
        expect(canRestoreNotSent(rec(env))).toBe(false)
        // history agrees after a replay
        const replayed = restoreRefusedNotSent(env.sessions.s1.messages as never, env.sessions.s1.messages as never, env.sessions.s1.inputDeliveries as never)
        expect((replayed as Array<{ id: string; notSent?: string }>)[0]!.notSent).toBe('refused')
      })

      it('queued, then a plain non-retry-safe refusal (a re-used id, no afterQueued): not marked, as before (#10095)', () => {
        const env = env0()
        ack(env, 'queued', 'queued')
        ack(env, 'rejected', 'not_dispatched', false)
        expect(isRefusedNotSent(rec(env))).toBe(false)
        expect(bubbles(env)[0]!.notSent).toBeUndefined()
      })

      it('an immediate retry-safe rejection of a send that was never queued still removes the bubble', () => {
        const env = env0()
        ack(env, 'rejected', 'not_dispatched', true)
        expect(bubbles(env)).toHaveLength(0)
      })
    })

    it('routes a late input acknowledgement to the matching session/request (#7822)', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1', messages: [],
            inputDeliveries: {
              'user-1': {
                clientMessageId: 'user-1', sessionId: 's1', status: 'uncertain', delivery: 'unknown',
                retrySafe: false, pendingContextItemIds: ['ocr-1'], updatedAt: 1,
              },
            },
          },
          s2: { sessionId: 's2', messages: [], inputDeliveries: {} },
        },
      })
      dispatch(env, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
        status: 'accepted', delivery: 'dispatch_started', retrySafe: false,
        acceptedAt: 2, retentionExpiresAt: 602_000, dedupScope: 'process',
        context: { version: 1, acceptedItemIds: ['ocr-1'], supportedKinds: ['text', 'image'], supportedLifetimes: ['one_turn'] },
      })
      expect((env.sessions.s1.inputDeliveries as Record<string, any>)?.['user-1']).toMatchObject({
        status: 'accepted', pendingContextItemIds: [],
      })
      expect(env.sessions.s2.inputDeliveries).toEqual({})
    })

    it('rolls back only the matching optimistic turn on a definitive safe rejection', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [
              { id: 'user-1', type: 'user_input', content: 'first', timestamp: 1 },
              { id: 'thinking', type: 'thinking', content: '', timestamp: 1 },
              { id: 'newer', type: 'user_input', content: 'newer', timestamp: 2 },
            ],
            streamingMessageId: 'pending', pendingClientMessageId: 'user-1', isIdle: false,
            inputDeliveries: {
              'user-1': {
                clientMessageId: 'user-1', sessionId: 's1', status: 'uncertain', delivery: 'unknown',
                retrySafe: false, pendingContextItemIds: [], updatedAt: 1,
              },
            },
          },
        },
      })
      dispatch(env, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        dedupScope: 'process', reason: 'not_runnable',
      })
      expect(env.sessions.s1.messages.map(message => message.id)).toEqual(['newer'])
      expect(env.sessions.s1).toMatchObject({
        streamingMessageId: null, pendingClientMessageId: null, isIdle: true,
      })
    })

    describe('#9912: an input applied without a turn (accepted, not_dispatched) retires the sender\'s faked turn', () => {
      const seed = (extra: Record<string, unknown> = {}) => makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [
              { id: 'older', type: 'user_input', content: 'older', timestamp: 1 },
              { id: 'user-1', type: 'user_input', content: '/model claude-opus-4-1', timestamp: 2 },
              { id: 'thinking', type: 'thinking', content: '', timestamp: 2 },
            ],
            streamingMessageId: 'pending', pendingClientMessageId: 'user-1', isIdle: true,
            busyReason: 'turn', backgroundShellCount: 0,
            inputDeliveries: {
              'user-1': {
                clientMessageId: 'user-1', sessionId: 's1', status: 'uncertain', delivery: 'unknown',
                retrySafe: false, pendingContextItemIds: [], updatedAt: 1,
              },
            },
            ...extra,
          },
        },
      })
      const ack = (status: string, delivery: string, extra: Record<string, unknown> = {}) => ({
        type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1', status, delivery,
        retrySafe: false, dedupScope: 'process', ...extra,
      })
      const applied = () => ack('accepted', 'not_dispatched', {
        acceptedAt: 3, reason: 'model_command_applied', message: 'Model set to claude-opus-4-1 for this session. The next turn uses it.',
      })

      it('clears the thinking row, the pending ids and the optimistic busyReason, and keeps the user message', () => {
        const env = seed()
        dispatch(env, applied())
        expect(env.sessions.s1.messages.map(m => m.id)).toEqual(['older', 'user-1'])
        expect(env.sessions.s1).toMatchObject({
          streamingMessageId: null, pendingClientMessageId: null, busyReason: null, isIdle: true,
        })
        expect((env.sessions.s1.inputDeliveries as Record<string, any>)['user-1']).toMatchObject({
          status: 'accepted', delivery: 'not_dispatched',
        })
      })

      it('puts back background-shells when the session still tracks a shell', () => {
        const env = seed({ backgroundShellCount: 2 })
        dispatch(env, applied())
        expect(env.sessions.s1.busyReason).toBe('background-shells')
      })

      it('leaves an unknown busyReason unknown, and a running turn\'s busyReason alone', () => {
        const unknown = seed({ busyReason: undefined })
        dispatch(unknown, applied())
        expect(unknown.sessions.s1.busyReason).toBeUndefined()
        expect(unknown.sessions.s1.streamingMessageId).toBe(null)

        const running = seed({ isIdle: false })
        dispatch(running, applied())
        expect(running.sessions.s1.busyReason).toBe('turn')
        expect(running.sessions.s1.streamingMessageId).toBe(null)
      })

      it('does not touch another send\'s pending turn, or a live stream', () => {
        const other = seed({ pendingClientMessageId: 'user-2' })
        dispatch(other, applied())
        expect(other.sessions.s1).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'user-2', busyReason: 'turn' })
        expect(other.sessions.s1.messages.some(m => m.id === 'thinking')).toBe(true)

        const live = seed({ streamingMessageId: 'msg-live' })
        dispatch(live, applied())
        expect(live.sessions.s1).toMatchObject({ streamingMessageId: 'msg-live', pendingClientMessageId: 'user-1', busyReason: 'turn' })
        expect(live.sessions.s1.messages.some(m => m.id === 'thinking')).toBe(true)
      })

      it('leaves the faked turn for every other acknowledgement shape', () => {
        for (const [status, delivery, extra] of [
          ['accepted', 'dispatch_started', {}],
          ['accepted', 'evaluation_held', {}],
          ['queued', 'queued', {}],
          ['duplicate', 'dispatch_started', {}],
          ['uncertain', 'unknown', {}],
          ['rejected', 'not_dispatched', { retrySafe: false, reason: 'payload_mismatch' }],
        ] as const) {
          const env = seed()
          dispatch(env, ack(status, delivery, extra))
          expect(env.sessions.s1, `${status}/${delivery}`).toMatchObject({
            streamingMessageId: 'pending', pendingClientMessageId: 'user-1', busyReason: 'turn',
          })
          expect(env.sessions.s1.messages.some(m => m.id === 'thinking'), `${status}/${delivery}`).toBe(true)
        }
      })
    })

    describe('#9912 review: duplicate acks and the queued path restore what the sender changed', () => {
      const ack = (id: string, status: string, delivery: string, extra: Record<string, unknown> = {}) => ({
        type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery,
        retrySafe: false, dedupScope: 'process', ...extra,
      })

      it('duplicate + not_dispatched (a retransmitted applied /model) retires the owned faked turn like accepted', () => {
        const seedTurn = (extra: Record<string, unknown> = {}) => makeAdapter({
          sessions: {
            s1: {
              sessionId: 's1',
              messages: [
                { id: 'user-1', type: 'user_input', content: '/model claude-opus-4-1', timestamp: 2 },
                { id: 'thinking', type: 'thinking', content: '', timestamp: 2 },
              ],
              streamingMessageId: 'pending', pendingClientMessageId: 'user-1', isIdle: true,
              busyReason: 'turn', backgroundShellCount: 1, inputDeliveries: {},
              ...extra,
            },
          },
        })
        const env = seedTurn()
        dispatch(env, ack('user-1', 'duplicate', 'not_dispatched', { acceptedAt: 3 }))
        expect(env.sessions.s1.messages.map(m => m.id)).toEqual(['user-1'])
        expect(env.sessions.s1).toMatchObject({
          streamingMessageId: null, pendingClientMessageId: null, busyReason: 'background-shells',
        })
        // Same ownership rule: another send's pending turn is left alone.
        const other = seedTurn({ pendingClientMessageId: 'user-2' })
        dispatch(other, ack('user-1', 'duplicate', 'not_dispatched', { acceptedAt: 3 }))
        expect(other.sessions.s1).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'user-2', busyReason: 'turn' })
      })

      // The dashboard's queued path: a background shell holds an idle model busy, the send
      // writes busyReason 'turn' and an optimistic Queued entry, and never a 'pending' stream.
      const seedQueued = (entry: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [{ id: 'q1', type: 'user_input', content: '/model claude-opus-4-1', timestamp: 2 }],
            streamingMessageId: null, pendingClientMessageId: null, isIdle: false,
            busyReason: 'turn', backgroundShellCount: 1,
            queuedMessages: [{ clientMessageId: 'q1', text: '/model claude-opus-4-1', queuedAt: 2, status: 'pending' as const, busyReasonSetToTurn: true as const, ...entry }],
            inputDeliveries: {},
            ...extra,
          },
        },
      })

      for (const status of ['accepted', 'duplicate'] as const) {
        it(`${status} + not_dispatched: the Queued entry goes and busyReason reads background-shells again`, () => {
          const env = seedQueued()
          dispatch(env, ack('q1', status, 'not_dispatched', { acceptedAt: 3, reason: 'model_command_applied' }))
          expect(env.sessions.s1.queuedMessages).toEqual([])
          expect(env.sessions.s1.busyReason).toBe('background-shells')
          expect(env.sessions.s1.messages.map(m => m.id)).toEqual(['q1'])
        })
      }

      it('a retry-safe refusal (a refused /model) also puts busyReason back', () => {
        const env = seedQueued()
        dispatch(env, ack('q1', 'rejected', 'not_dispatched', { retrySafe: true, reason: 'model_command_invalid' }))
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(env.sessions.s1.busyReason).toBe('background-shells')
      })

      it('no shell tracked any more: not busy', () => {
        const env = seedQueued({}, { backgroundShellCount: 0 })
        dispatch(env, ack('q1', 'accepted', 'not_dispatched', { acceptedAt: 3 }))
        expect(env.sessions.s1.busyReason).toBe(null)
      })

      it('only when this send wrote \'turn\': an entry without the mark, a dispatched send, or a reason no longer \'turn\' is left alone', () => {
        const unmarked = seedQueued({ busyReasonSetToTurn: undefined })
        dispatch(unmarked, ack('q1', 'accepted', 'not_dispatched', { acceptedAt: 3 }))
        expect(unmarked.sessions.s1.queuedMessages).toEqual([])
        expect(unmarked.sessions.s1.busyReason).toBe('turn')

        const dispatched = seedQueued()
        dispatch(dispatched, ack('q1', 'accepted', 'dispatch_started', { acceptedAt: 3 }))
        expect(dispatched.sessions.s1.queuedMessages).toEqual([])
        expect(dispatched.sessions.s1.busyReason).toBe('turn')

        const moved = seedQueued({}, { busyReason: 'background-shells' })
        dispatch(moved, ack('q1', 'accepted', 'not_dispatched', { acceptedAt: 3 }))
        expect(moved.sessions.s1.busyReason).toBe('background-shells')

        const confirmed = seedQueued({ status: 'confirmed' })
        dispatch(confirmed, ack('q1', 'accepted', 'not_dispatched', { acceptedAt: 3 }))
        expect(confirmed.sessions.s1.busyReason).toBe('turn')
        expect(confirmed.sessions.s1.queuedMessages!.map(q => q.clientMessageId)).toEqual(['q1'])
      })

      it('a real turn the daemon reports in between (agent_busy) keeps busyReason \'turn\' when the stale ack arrives', () => {
        const env = seedQueued()
        // Another client starts a real turn while this send is still unacknowledged.
        dispatch(env, { type: 'agent_busy', sessionId: 's1' })
        expect(env.sessions.s1.queuedMessages![0].busyReasonSetToTurn).toBeUndefined()
        dispatch(env, ack('q1', 'rejected', 'not_dispatched', { retrySafe: true, reason: 'model_command_busy' }))
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(env.sessions.s1.busyReason).toBe('turn')
      })

      it('a background_work_changed reporting busyReason \'turn\' clears the mark too; one reporting shells does not', () => {
        const env = seedQueued()
        dispatch(env, { type: 'background_work_changed', sessionId: 's1', pending: [], busyReason: 'turn', backgroundShellCount: 1 })
        dispatch(env, ack('q1', 'accepted', 'not_dispatched', { acceptedAt: 3 }))
        expect(env.sessions.s1.busyReason).toBe('turn')

        const shells = seedQueued()
        dispatch(shells, { type: 'background_work_changed', sessionId: 's1', pending: [], busyReason: 'background-shells', backgroundShellCount: 1 })
        expect(shells.sessions.s1.queuedMessages![0].busyReasonSetToTurn).toBe(true)
      })
    })

    describe('#9800: an acknowledgement that the input left no queue behind clears its Queued entry', () => {
      const pendingEntry = (id: string, text: string) => ({ clientMessageId: id, text, queuedAt: 2, status: 'pending' as const })
      const seed = () => makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [
              { id: 'a', type: 'user_input', content: 'first text', timestamp: 2 },
              { id: 'b', type: 'user_input', content: 'second text', timestamp: 3 },
            ],
            queuedMessages: [pendingEntry('a', 'first text'), pendingEntry('b', 'second text')],
            inputDeliveries: {},
          },
        },
      })
      const ack = (id: string, status: string, delivery: string, extra: Record<string, unknown> = {}) => ({
        type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery,
        retrySafe: false, dedupScope: 'process', ...extra,
      })

      it('dispatch_started: the entry goes, the message and its text stay, the other entry is untouched', () => {
        const env = seed()
        dispatch(env, ack('b', 'accepted', 'dispatch_started', { acceptedAt: 5 }))
        expect(env.sessions.s1.queuedMessages!.map(q => q.clientMessageId)).toEqual(['a'])
        expect(env.sessions.s1.messages.map(m => [m.id, m.content])).toEqual([['a', 'first text'], ['b', 'second text']])
        expect((env.sessions.s1.inputDeliveries as Record<string, any>).b).toMatchObject({ status: 'accepted', delivery: 'dispatch_started' })
      })

      it('a pending entry (the client\'s own guess) loses its badge on dispatch_started', () => {
        const env = seed()
        expect(env.sessions.s1.queuedMessages!.find(q => q.clientMessageId === 'b')!.status).toBe('pending')
        dispatch(env, ack('b', 'accepted', 'dispatch_started'))
        expect(env.sessions.s1.queuedMessages!.some(q => q.clientMessageId === 'b')).toBe(false)
      })

      it('a confirmed entry (the daemon announced it) keeps its badge on dispatch_started', () => {
        const env = seed()
        env.sessions.s1.queuedMessages = [pendingEntry('a', 'first text'), { ...pendingEntry('b', 'second text'), status: 'confirmed' as const }]
        dispatch(env, ack('b', 'accepted', 'dispatch_started'))
        expect(env.sessions.s1.queuedMessages!.map(q => q.clientMessageId)).toEqual(['a', 'b'])
      })

      it('a confirmed entry keeps its badge on a not-retry-safe not_dispatched acknowledgement', () => {
        const env = seed()
        env.sessions.s1.queuedMessages = [pendingEntry('a', 'first text'), { ...pendingEntry('b', 'second text'), status: 'confirmed' as const }]
        dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'payload_mismatch' }))
        expect(env.sessions.s1.queuedMessages!.map(q => q.clientMessageId)).toEqual(['a', 'b'])
      })

      it('queued: the entry stays (the daemon holds it)', () => {
        const env = seed()
        dispatch(env, ack('b', 'queued', 'queued', { acceptedAt: 5 }))
        expect(env.sessions.s1.queuedMessages!.map(q => q.clientMessageId)).toEqual(['a', 'b'])
      })

      it('an acknowledgement still waiting on the provider (uncertain, unknown) leaves the entry', () => {
        const env = seed()
        dispatch(env, ack('b', 'uncertain', 'unknown', { reason: 'admission_pending' }))
        expect(env.sessions.s1.queuedMessages!.map(q => q.clientMessageId)).toEqual(['a', 'b'])
      })

      it('a refusal that is not retry-safe also clears it, and keeps the message', () => {
        const env = seed()
        dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'connection_not_authorized' }))
        expect(env.sessions.s1.queuedMessages!.map(q => q.clientMessageId)).toEqual(['a'])
        expect(env.sessions.s1.messages.map(m => m.id)).toEqual(['a', 'b'])
      })

      describe('#9844: a refused message is marked on its bubble, a dispatched one is not', () => {
        const marks = (env: ReturnType<typeof seed>) => env.sessions.s1.messages.map(m => [m.id, m.notSent])

        it('refused and not retry-safe: the bubble keeps its text and reads not sent', () => {
          const env = seed()
          dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'connection_not_authorized' }))
          expect(marks(env)).toEqual([['a', undefined], ['b', 'refused']])
          expect(env.sessions.s1.messages.map(m => m.content)).toEqual(['first text', 'second text'])
        })

        it('refused with no Queued entry for it (the daemon was idle): still marked', () => {
          const env = seed()
          env.sessions.s1.queuedMessages = []
          dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'provider_rejected' }))
          expect(marks(env)).toEqual([['a', undefined], ['b', 'refused']])
        })

        it('dispatched normally: no mark', () => {
          const env = seed()
          dispatch(env, ack('b', 'accepted', 'dispatch_started', { acceptedAt: 5 }))
          expect(marks(env)).toEqual([['a', undefined], ['b', undefined]])
        })

        it('queued, uncertain, or applied without a turn: no mark', () => {
          for (const [status, delivery] of [['queued', 'queued'], ['uncertain', 'unknown'], ['accepted', 'not_dispatched']] as const) {
            const env = seed()
            dispatch(env, ack('b', status, delivery, { acceptedAt: 5 }))
            expect(marks(env), `${status}/${delivery}`).toEqual([['a', undefined], ['b', undefined]])
          }
        })

        it('a retry-safe refusal still removes the bubble (the draft comes back), it is not marked', () => {
          const env = seed()
          dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: true, reason: 'not_runnable' }))
          expect(env.sessions.s1.messages.map(m => m.id)).toEqual(['a'])
        })

        it('an id re-used for a different payload (payload_mismatch) does not mark the message the daemon admitted', () => {
          const env = seed()
          dispatch(env, ack('b', 'accepted', 'dispatch_started', { acceptedAt: 5 }))
          dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'payload_mismatch' }))
          expect(marks(env)).toEqual([['a', undefined], ['b', undefined]])
        })

        it('admission outlasts any number of later refusals of the same id (dispatched, then refused twice)', () => {
          const env = seed()
          dispatch(env, ack('b', 'accepted', 'dispatch_started', { acceptedAt: 5 }))
          for (let i = 0; i < 3; i++) {
            dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'budget_paused' }))
            expect(marks(env), `refusal ${i + 1}`).toEqual([['a', undefined], ['b', undefined]])
          }
        })

        it('admission outlasts later refusals when the first word was queued', () => {
          const env = seed()
          dispatch(env, ack('b', 'queued', 'queued', { acceptedAt: 5 }))
          for (let i = 0; i < 3; i++) {
            dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'budget_paused' }))
            expect(marks(env), `refusal ${i + 1}`).toEqual([['a', undefined], ['b', undefined]])
          }
        })

        for (const status of ['accepted', 'queued'] as const) {
          for (const attempt of [undefined, 1, 2]) {
            for (const reason of ['budget_paused', 'input_conflict']) {
              it(`${status}@1 survives ${reason} at attempt ${attempt} then duplicate@1`, () => {
                const env = seed()
                dispatch(env, ack('b', status, status === 'queued' ? 'queued' : 'dispatch_started', { attempt: 1 }))
                dispatch(env, ack('b', 'rejected', 'not_dispatched', { attempt, reason }))
                expect(marks(env)).toEqual([['a', undefined], ['b', undefined]])
                expect((env.sessions.s1.inputDeliveries as Record<string, any>).b.admitted).toBe(true)
                dispatch(env, ack('b', 'duplicate', 'dispatch_started', { attempt: 1 }))
                expect(marks(env)).toEqual([['a', undefined], ['b', undefined]])
                expect((env.sessions.s1.inputDeliveries as Record<string, any>).b).toMatchObject({ status: 'duplicate', attempt: 1, admitted: true })
              })
            }
          }
        }

        it('a refusal for an id the daemon had already admitted does not mark it', () => {
          const env = seed()
          dispatch(env, ack('b', 'queued', 'queued', { acceptedAt: 5 }))
          dispatch(env, ack('b', 'rejected', 'not_dispatched', { retrySafe: false, reason: 'provider_rejected' }))
          expect(marks(env)).toEqual([['a', undefined], ['b', undefined]])
        })
      })

      it('an id with no queued entry changes nothing (the sessions array is not rewritten)', () => {
        const env = seed()
        const before = env.sessions.s1.queuedMessages
        dispatch(env, ack('zzz', 'accepted', 'dispatch_started'))
        expect(env.sessions.s1.queuedMessages).toBe(before)
      })
    })

    it('reconciles a server message_queued by appending a confirmed entry', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], queuedMessages: [] } },
      })
      dispatch(env, {
        type: 'message_queued',
        sessionId: 's1',
        clientMessageId: 'uin-1',
        text: 'follow-up',
        queueLength: 1,
      })
      expect(env.sessions.s1.queuedMessages).toMatchObject([
        { clientMessageId: 'uin-1', text: 'follow-up', status: 'confirmed' },
      ])
    })

    it('flips an optimistic pending entry to confirmed (dedup by clientMessageId)', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            queuedMessages: [
              { clientMessageId: 'uin-1', text: 'follow-up', queuedAt: 10, status: 'pending' },
            ],
          },
        },
      })
      dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'uin-1', text: 'follow-up', queueLength: 1 })
      expect(env.sessions.s1.queuedMessages).toEqual([
        { clientMessageId: 'uin-1', text: 'follow-up', queuedAt: 10, status: 'confirmed' },
      ])
    })

    it('removes the dequeued entry by clientMessageId on flush', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            queuedMessages: [
              { clientMessageId: 'uin-1', text: 'a', queuedAt: 10, status: 'confirmed' },
              { clientMessageId: 'uin-2', text: 'b', queuedAt: 11, status: 'confirmed' },
            ],
          },
        },
      })
      dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'uin-1', queueLength: 1, reason: 'flush' })
      expect(env.sessions.s1.queuedMessages).toEqual([
        { clientMessageId: 'uin-2', text: 'b', queuedAt: 11, status: 'confirmed' },
      ])
    })

    it('removes the FIFO head when message_dequeued echoes no clientMessageId', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            queuedMessages: [
              { text: 'a', queuedAt: 10, status: 'confirmed' },
              { text: 'b', queuedAt: 11, status: 'confirmed' },
            ],
          },
        },
      })
      dispatch(env, { type: 'message_dequeued', sessionId: 's1', queueLength: 1, reason: 'flush' })
      expect(env.sessions.s1.queuedMessages).toEqual([{ text: 'b', queuedAt: 11, status: 'confirmed' }])
    })

    it('does not bleed across sessions — only the targeted session is mutated', () => {
      const env = makeAdapter({
        sessions: {
          s1: { sessionId: 's1', messages: [], queuedMessages: [] },
          s2: { sessionId: 's2', messages: [], queuedMessages: [] },
        },
      })
      dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'uin-1', text: 'hi', queueLength: 1 })
      expect(env.sessions.s1.queuedMessages).toHaveLength(1)
      expect(env.sessions.s2.queuedMessages).toEqual([])
    })

    it('self-heals a leftover orphan on the next dequeue via the authoritative queueLength (#5950)', () => {
      // uin-0's message_dequeued was lost, leaving a stuck "Queued" badge. The
      // server now flushes uin-1 with queueLength: 0 → both entries clear.
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            queuedMessages: [
              { clientMessageId: 'uin-0', text: 'orphan', queuedAt: 9, status: 'confirmed' },
              { clientMessageId: 'uin-1', text: 'a', queuedAt: 10, status: 'confirmed' },
            ],
          },
        },
      })
      dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'uin-1', queueLength: 0, reason: 'flush' })
      expect(env.sessions.s1.queuedMessages).toEqual([])
    })

    it('reconciles a faked-fresh turn → clears streamingMessageId + owner + strips thinking bubble in one step (#6291 / #6302)', () => {
      // The client judged 'not busy', faked a fresh working turn (a 'thinking'
      // bubble + streamingMessageId: 'pending', pendingClientMessageId: uin-1) for
      // uin-1; the server queues it instead. The message_queued must retire that
      // optimistic turn in the SAME state update that confirms the queued entry —
      // not 5s later.
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            streamingMessageId: 'pending',
            pendingClientMessageId: 'uin-1',
            messages: [
              { id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 },
              { id: 'thinking', type: 'thinking', content: '', timestamp: 0 },
            ],
            queuedMessages: [],
          },
        },
      })
      dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'uin-1', text: 'hi', queueLength: 1 })
      expect(env.sessions.s1.streamingMessageId).toBeNull()
      expect(env.sessions.s1.pendingClientMessageId).toBeNull()
      expect(env.sessions.s1.messages).toEqual([
        { id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 },
      ])
      expect(env.sessions.s1.queuedMessages).toMatchObject([
        { clientMessageId: 'uin-1', text: 'hi', status: 'confirmed' },
      ])
    })

    it('#6302 — another client\'s queued send leaves THIS client\'s pending turn intact (owner mismatch)', () => {
      // Multi-client: this client owns the pending turn for uin-1. A DIFFERENT
      // client's mid-turn send (uin-2) is broadcast as message_queued. Even though
      // streamingMessageId is still 'pending', the owner ids differ — so this
      // client's spinner + thinking bubble must survive; only the queue grows.
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            streamingMessageId: 'pending',
            pendingClientMessageId: 'uin-1',
            messages: [
              { id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 },
              { id: 'thinking', type: 'thinking', content: '', timestamp: 0 },
            ],
            queuedMessages: [],
          },
        },
      })
      dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'uin-2', text: 'theirs', queueLength: 1 })
      expect(env.sessions.s1.streamingMessageId).toBe('pending')
      expect(env.sessions.s1.pendingClientMessageId).toBe('uin-1')
      expect(env.sessions.s1.messages).toEqual([
        { id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 },
        { id: 'thinking', type: 'thinking', content: '', timestamp: 0 },
      ])
      expect(env.sessions.s1.queuedMessages).toMatchObject([
        { clientMessageId: 'uin-2', text: 'theirs', status: 'confirmed' },
      ])
    })

    it('leaves a genuinely live turn (real stream id) untouched on message_queued (#6291)', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            streamingMessageId: 'resp-7',
            messages: [{ id: 'thinking', type: 'thinking', content: '', timestamp: 0 }],
            queuedMessages: [],
          },
        },
      })
      dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'uin-2', text: 'follow-up', queueLength: 1 })
      // A real live turn keeps its stream id and thinking bubble; only the queue grows.
      expect(env.sessions.s1.streamingMessageId).toBe('resp-7')
      expect(env.sessions.s1.messages).toEqual([
        { id: 'thinking', type: 'thinking', content: '', timestamp: 0 },
      ])
      expect(env.sessions.s1.queuedMessages).toHaveLength(1)
    })

    describe('a revived CLI start keeps the working indicator (#10113)', () => {
      const own = (): ChatMessage[] => [
        { id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 },
        { id: 'thinking', type: 'thinking', content: '', timestamp: 0 },
      ]
      const sentAfterStop = () =>
        makeAdapter({
          sessions: {
            s1: {
              sessionId: 's1',
              streamingMessageId: 'pending',
              pendingClientMessageId: 'uin-1',
              messages: own(),
              queuedMessages: [],
            },
          },
        })
      const queuedOwn = (env: ReturnType<typeof makeAdapter>) =>
        dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'uin-1', text: 'hi', queueLength: 1 })
      const flush = (env: ReturnType<typeof makeAdapter>, id = 'uin-1', queueLength = 0) =>
        dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: id, queueLength, reason: 'flush' })

      it('send, queued echo, flush: the indicator is back, owned by the send, the Queued badge gone', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        // The echo retires the faked turn and remembers the entry waits on the CLI start.
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.queuedMessages).toMatchObject([{ clientMessageId: 'uin-1', awaitingTurnStart: true }])
        flush(env)
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(env.sessions.s1.streamingMessageId).toBe('pending')
        expect(env.sessions.s1.pendingClientMessageId).toBe('uin-1')
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['uin-1', 'thinking'])
      })

      it('another client\'s item flushing shows nothing', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'theirs', text: 'x', queueLength: 2 })
        flush(env, 'theirs', 1)
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['uin-1'])
        // Their entry carries no mark either.
        expect(env.sessions.s1.queuedMessages).toMatchObject([{ clientMessageId: 'uin-1', awaitingTurnStart: true }])
      })

      it('an item queued mid-turn (no faked turn to retire) never re-arms on flush', () => {
        const env = makeAdapter({
          sessions: {
            s1: {
              sessionId: 's1',
              streamingMessageId: null,
              pendingClientMessageId: null,
              messages: [{ id: 'q-1', type: 'user_input', content: 'later', timestamp: 0 }],
              queuedMessages: [{ clientMessageId: 'q-1', text: 'later', queuedAt: 0, status: 'pending' }],
            },
          },
        })
        dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'q-1', text: 'later', queueLength: 1 })
        flush(env, 'q-1')
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['q-1'])
      })

      it('a real stream already running is left alone by the flush', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        env.sessions.s1.streamingMessageId = 'resp-1'
        flush(env)
        expect(env.sessions.s1.streamingMessageId).toBe('resp-1')
      })

      it('an interrupted or cancelled dequeue (Stop during the wait) does not re-arm', () => {
        for (const reason of ['interrupted', 'cancelled']) {
          const env = sentAfterStop()
          queuedOwn(env)
          dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'uin-1', queueLength: 0, reason })
          expect(env.sessions.s1.streamingMessageId).toBeNull()
          expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(false)
        }
      })

      it('session_stopped retires a re-armed pending turn, and leaves a real stream id alone', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        flush(env)
        expect(env.sessions.s1.streamingMessageId).toBe('pending')
        dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 0 })
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.pendingClientMessageId).toBeNull()
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['uin-1'])

        const live = makeAdapter({
          sessions: { s1: { sessionId: 's1', streamingMessageId: 'resp-1', messages: own(), queuedMessages: [] } },
        })
        dispatch(live, { type: 'session_stopped', sessionId: 's1', code: 0 })
        expect(live.sessions.s1.streamingMessageId).toBe('resp-1')
      })

      it('agent_idle with no stream_start removes the empty placeholder and clears the owner', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        flush(env)
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.pendingClientMessageId).toBeNull()
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['uin-1'])
      })

      it('agent_idle never removes a thinking bubble that has content', () => {
        const env = sentAfterStop()
        env.sessions.s1.messages = [
          { id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 },
          { id: 'th-1', type: 'thinking', content: 'reasoning', timestamp: 0 },
          { id: 'thinking', type: 'thinking', content: '', timestamp: 0, thinkingStreaming: true },
        ]
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['uin-1', 'th-1', 'thinking'])
      })

      const stoppedTurnFrames = (env: ReturnType<typeof makeAdapter>) => {
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 0 })
      }

      it('the stopped turn\'s agent_idle and session_stopped before the echo leave the first faked turn whole', () => {
        const env = sentAfterStop()
        stoppedTurnFrames(env)
        expect(env.sessions.s1.streamingMessageId).toBe('pending')
        expect(env.sessions.s1.pendingClientMessageId).toBe('uin-1')
        expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(true)
        queuedOwn(env)
        flush(env)
        expect(env.sessions.s1.streamingMessageId).toBe('pending')
        expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(true)
      })

      it('once the send is acknowledged as running, agent_idle with no stream leaves nothing behind', () => {
        const env = sentAfterStop()
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'uin-1', status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process', acceptedAt: 5 })
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.pendingClientMessageId).toBeNull()
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['uin-1'])
      })

      it('a re-armed turn whose placeholder was removed ends with its own Stop, queued ack on record', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'uin-1', status: 'queued', delivery: 'queued', retrySafe: false, dedupScope: 'process', acceptedAt: 5 })
        flush(env)
        expect(env.sessions.s1.streamingMessageId).toBe('pending')
        // A thinking stream_start removes the placeholder (the client handler does this; stand in for it).
        env.sessions.s1.messages = env.sessions.s1.messages.filter((m) => m.id !== 'thinking')
        stoppedTurnFrames(env)
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.pendingClientMessageId).toBeNull()
      })

      it('a lone session_stopped for an acknowledged send retires its turn', () => {
        const env = sentAfterStop()
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'uin-1', status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process', acceptedAt: 5 })
        dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 0 })
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(false)
      })

      it('a content-bearing bubble that carries the placeholder id is never removed', () => {
        const env = sentAfterStop()
        env.sessions.s1.messages = [
          { id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 },
          { id: 'thinking', type: 'thinking', content: 'reasoning', timestamp: 0 },
        ]
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'uin-1', status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process', acceptedAt: 5 })
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        expect(env.sessions.s1.messages.map((m) => m.id)).toEqual(['uin-1', 'thinking'])
      })

      it('session_stopped after a result already cleared the stream removes a re-armed placeholder', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        flush(env)
        env.sessions.s1.streamingMessageId = null
        dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 0 })
        expect(env.sessions.s1.pendingClientMessageId).toBeNull()
        expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(false)
      })

      it('each arming gets its own token, so a send\'s timer can tell a re-armed turn from its own', () => {
        const env = sentAfterStop()
        const first = makeThinkingPlaceholder()
        env.sessions.s1.messages = [{ id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0 }, first]
        expect(isOwnArming(env.sessions.s1.messages, first.pendingArm?.token)).toBe(true)
        queuedOwn(env)
        flush(env)
        expect(isOwnArming(env.sessions.s1.messages, first.pendingArm?.token)).toBe(false)
      })

      it('a bubble marked Not sent is not given an indicator', () => {
        const env = sentAfterStop()
        queuedOwn(env)
        env.sessions.s1.messages = [{ id: 'uin-1', type: 'user_input', content: 'hi', timestamp: 0, notSent: 'interrupted' }]
        flush(env)
        expect(env.sessions.s1.streamingMessageId).toBeNull()
      })
    })

    describe('a send made while Stop settles keeps the working indicator (#10121)', () => {
      const ack = {
        clientMessageId: 'mine',
        sessionId: 's1',
        status: 'queued' as const,
        delivery: 'queued' as const,
        retrySafe: false,
        wasQueued: true as const,
        pendingContextItemIds: [],
        updatedAt: 1,
      }
      // The session still reads busy: a send is an ordinary queued follow-up (no faked turn).
      const busyWithFollowUp = () =>
        makeAdapter({
          sessions: {
            s1: {
              sessionId: 's1',
              isIdle: false,
              streamingMessageId: null,
              pendingClientMessageId: null,
              messages: [
                { id: 'mine', type: 'user_input', content: 'next', timestamp: 0 },
                { id: 'theirs', type: 'user_input', content: 'other', timestamp: 0 },
              ],
              queuedMessages: [{ clientMessageId: 'mine', text: 'next', queuedAt: 0, status: 'pending' }],
              inputDeliveries: { mine: { ...ack, status: 'uncertain', delivery: 'unknown', wasQueued: undefined } },
            },
          },
        })
      // #10124: a real daemon acks a held send `queued` straight after `message_queued`.
      const queueMine = (env: ReturnType<typeof makeAdapter>) => {
        dispatch(env, { type: 'message_queued', sessionId: 's1', clientMessageId: 'mine', text: 'next', queueLength: 1 })
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'mine', status: 'queued', delivery: 'queued', retrySafe: false, dedupScope: 'process' })
        expect((env.sessions.s1.inputDeliveries as Record<string, { status?: string }> | undefined)?.mine?.status).toBe('queued')
      }
      const stopFrames = (env: ReturnType<typeof makeAdapter>) => {
        dispatch(env, { type: 'result', sessionId: 's1', turnOutcome: 'stopped', interrupted: true })
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        dispatch(env, { type: 'session_stopped', sessionId: 's1', code: 0 })
      }
      const flushMine = (env: ReturnType<typeof makeAdapter>) =>
        dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'mine', queueLength: 0, reason: 'flush' })

      it('Stop, send while busy, the stopped turn\'s frames, flush: the indicator is up', () => {
        const env = busyWithFollowUp()
        queueMine(env)
        expect(env.sessions.s1.queuedMessages?.[0]?.awaitingTurnStart).toBeUndefined()
        stopFrames(env)
        expect(env.sessions.s1.queuedMessages).toMatchObject([{ clientMessageId: 'mine', awaitingTurnStart: true }])
        flushMine(env)
        expect(env.sessions.s1.streamingMessageId).toBe('pending')
        expect(env.sessions.s1.pendingClientMessageId).toBe('mine')
        expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(true)
      })

      it('a duplicate-acked own item is marked too (#10124)', () => {
        const env = busyWithFollowUp()
        queueMine(env)
        dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'mine', status: 'duplicate', delivery: 'queued', retrySafe: false, dedupScope: 'process' })
        expect((env.sessions.s1.inputDeliveries as Record<string, { status?: string }> | undefined)?.mine?.status).toBe('duplicate')
        stopFrames(env)
        expect(env.sessions.s1.queuedMessages).toMatchObject([{ clientMessageId: 'mine', awaitingTurnStart: true }])
      })

      it('the same follow-up behind a turn that completes normally gets no indicator', () => {
        const env = busyWithFollowUp()
        queueMine(env)
        dispatch(env, { type: 'result', sessionId: 's1' })
        dispatch(env, { type: 'agent_idle', sessionId: 's1' })
        expect(env.sessions.s1.queuedMessages?.[0]?.awaitingTurnStart).toBeUndefined()
        flushMine(env)
        expect(env.sessions.s1.streamingMessageId).toBeNull()
        expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(false)
      })

      it('another client\'s item is not marked and shows nothing at its flush', () => {
        const env = busyWithFollowUp()
        env.sessions.s1.queuedMessages = [{ clientMessageId: 'theirs', text: 'other', queuedAt: 0, status: 'confirmed' }]
        stopFrames(env)
        expect(env.sessions.s1.queuedMessages?.[0]?.awaitingTurnStart).toBeUndefined()
        dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'theirs', queueLength: 0, reason: 'flush' })
        expect(env.sessions.s1.streamingMessageId).toBeNull()
      })

      it('a Stop with nothing queued marks nothing and leaves the queue untouched', () => {
        const env = busyWithFollowUp()
        env.sessions.s1.queuedMessages = []
        const before = env.sessions.s1.queuedMessages
        stopFrames(env)
        expect(env.sessions.s1.queuedMessages).toBe(before)
      })

      it('an interrupted or cancelled dequeue after the mark does not re-arm', () => {
        for (const reason of ['interrupted', 'cancelled']) {
          const env = busyWithFollowUp()
          queueMine(env)
          stopFrames(env)
          dispatch(env, { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'mine', queueLength: 0, reason })
          expect(env.sessions.s1.streamingMessageId).toBeNull()
          expect(env.sessions.s1.messages.some((m) => m.id === 'thinking')).toBe(false)
        }
      })

      it('a refused or cancelled delivery is not marked', () => {
        for (const status of ['rejected', 'cancelled']) {
          const env = busyWithFollowUp()
          env.sessions.s1.inputDeliveries = { mine: { ...ack, status: status as 'rejected' } }
          stopFrames(env)
          expect(env.sessions.s1.queuedMessages?.[0]?.awaitingTurnStart).toBeUndefined()
        }
      })
    })
  })

  describe('plan_started', () => {
    it('clears pending-plan state on the target session', () => {
      const env = makeAdapter({
        sessions: {
          s1: { sessionId: 's1', messages: [], isPlanPending: true, planAllowedPrompts: ['x'] },
        },
      })
      dispatch(env, { type: 'plan_started', sessionId: 's1' })
      expect(env.sessions.s1.isPlanPending).toBe(false)
      expect(env.sessions.s1.planAllowedPrompts).toEqual([])
    })
  })

  describe('inactivity_warning', () => {
    it('stamps the soft check-in prompt onto its session', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, {
        type: 'inactivity_warning',
        sessionId: 's1',
        idleMs: 60_000,
        prefab: 'Still there?',
      })
      expect(env.sessions.s1.inactivityWarning).toMatchObject({
        idleMs: 60_000,
        prefab: 'Still there?',
      })
    })

    it('no-ops when the payload is invalid (handler returns null)', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, { type: 'inactivity_warning', sessionId: 's1', idleMs: 0, prefab: 'x' })
      expect(env.sessions.s1.inactivityWarning).toBeUndefined()
    })
  })

  describe('mcp_servers', () => {
    it('replaces the target session MCP-server list', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], mcpServers: [] } },
      })
      dispatch(env, {
        type: 'mcp_servers',
        sessionId: 's1',
        servers: [{ name: 'fs', status: 'connected' }],
      })
      expect(env.sessions.s1.mcpServers).toEqual([{ name: 'fs', status: 'connected' }])
    })

    // #7028: the per-server config scope must survive the store write verbatim
    // (and stay absent when the wire entry had none) — the dashboard reads it to
    // pre-select the remove-confirm scope.
    it('keeps each entry\'s config scope verbatim, and absent when not reported (#7028)', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], mcpServers: [] } },
      })
      dispatch(env, {
        type: 'mcp_servers',
        sessionId: 's1',
        servers: [
          { name: 'u', status: 'connected', scope: 'user' },
          { name: 'p', status: 'connected', scope: 'project' },
          { name: 'repo', status: 'configured' },
        ],
      })
      const stored = env.sessions.s1.mcpServers as McpServer[]
      expect(stored.map((s) => s.scope)).toEqual(['user', 'project', undefined])
      expect('scope' in stored[2]!).toBe(false)
    })

    it('falls back to the active session when sessionId is absent', () => {
      const env = makeAdapter({
        activeSessionId: 'active',
        sessions: { active: { sessionId: 'active', messages: [], mcpServers: [] } },
      })
      dispatch(env, { type: 'mcp_servers', servers: [] })
      expect(env.sessions.active.mcpServers).toEqual([])
    })

    // #6847: two-subscription routing. A client viewing sessions A+B with B
    // active must patch a session-A toggle re-emit onto A — not onto the
    // active session B. Pre-#6847 the server's live re-emit omitted sessionId,
    // so the active-session fallback misrouted it; this pins the post-fix
    // behaviour (explicit sessionId wins over the active fallback).
    it('routes to the NAMED session, not the active one, when both are subscribed (#6847)', () => {
      const env = makeAdapter({
        activeSessionId: 'sess-B',
        sessions: {
          'sess-A': { sessionId: 'sess-A', messages: [], mcpServers: [{ name: 'fs', status: 'connected' }] },
          'sess-B': { sessionId: 'sess-B', messages: [], mcpServers: [{ name: 'gh', status: 'connected' }] },
        },
      })
      dispatch(env, {
        type: 'mcp_servers',
        sessionId: 'sess-A',
        servers: [{ name: 'fs', status: 'disabled', enabled: false, canToggle: true }],
      })
      // Target session updated…
      expect(env.sessions['sess-A'].mcpServers).toEqual([
        { name: 'fs', status: 'disabled', enabled: false, canToggle: true },
      ])
      // …and the ACTIVE session's list is untouched.
      expect(env.sessions['sess-B'].mcpServers).toEqual([{ name: 'gh', status: 'connected' }])
    })
  })

  describe('session_usage', () => {
    it('stores the session cumulative usage', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, {
        type: 'session_usage',
        sessionId: 's1',
        cumulativeUsage: { inputTokens: 10, outputTokens: 20, costUsd: 0.5 },
      })
      expect(env.sessions.s1.cumulativeUsage).toMatchObject({
        inputTokens: 10,
        outputTokens: 20,
        costUsd: 0.5,
      })
    })
  })

  describe('session_cost_threshold_crossed', () => {
    it('stores the one-shot cost-warning banner (explicit sessionId only)', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [] } },
      })
      dispatch(env, {
        type: 'session_cost_threshold_crossed',
        sessionId: 's1',
        costUsd: 5,
        thresholdUsd: 4,
      })
      expect(env.sessions.s1.costThresholdWarning).toEqual({
        costUsd: 5,
        thresholdUsd: 4,
        dismissedAt: null,
      })
    })

    it('does NOT fall back to the active session when sessionId is missing', () => {
      const env = makeAdapter({
        activeSessionId: 'active',
        sessions: { active: { sessionId: 'active', messages: [] } },
      })
      dispatch(env, { type: 'session_cost_threshold_crossed', costUsd: 5, thresholdUsd: 4 })
      expect(env.sessions.active.costThresholdWarning).toBeUndefined()
    })
  })

  describe('dev_preview / dev_preview_stopped', () => {
    it('updates a request lifecycle by original port and rejects malformed status', () => {
      const env = makeAdapter({ sessions: { s1: { sessionId: 's1', messages: [] } } })
      for (const state of ['awaiting_consent', 'opening', 'active', 'closed'] as const) {
        dispatch(env, { type: 'dev_preview_status', sessionId: 's1', port: 3100, requestId: 'r1', state, reason: `Preview ${state}` })
        expect(env.sessions.s1.devPreviewRequests).toEqual([{ port: 3100, requestId: 'r1', state, reason: `Preview ${state}` }])
      }
      dispatch(env, { type: 'dev_preview_status', sessionId: 's1', port: 3100, requestId: 'r1', state: 'unknown' } as never)
      expect(env.sessions.s1.devPreviewRequests).toEqual([{ port: 3100, requestId: 'r1', state: 'closed', reason: 'Preview closed' }])
      dispatch(env, { type: 'dev_preview_status', sessionId: 's1', requestId: 'r1', state: 'failed', reason: 'Invalid preview request' })
      expect(env.sessions.s1.devPreviewRequests).toEqual([{ port: 3100, requestId: 'r1', state: 'failed', reason: 'Invalid preview request' }])
    })
    it('adds a dev-preview entry deduped by port', () => {
      const env = makeAdapter({
        sessions: { s1: { sessionId: 's1', messages: [], devPreviews: [] } },
      })
      dispatch(env, { type: 'dev_preview', sessionId: 's1', port: 3000, url: 'http://localhost:3000' })
      expect(env.sessions.s1.devPreviews).toEqual([
        { port: 3000, url: 'http://localhost:3000' },
      ])
    })

    it('removes the dev-preview entry matching the stopped port', () => {
      const env = makeAdapter({
        sessions: {
          s1: {
            sessionId: 's1',
            messages: [],
            devPreviews: [{ port: 3000, url: 'http://localhost:3000' }],
          },
        },
      })
      dispatch(env, { type: 'dev_preview_stopped', sessionId: 's1', port: 3000 })
      expect(env.sessions.s1.devPreviews).toEqual([])
    })
  })

  describe('web_feature_status', () => {
    it('replaces the flat webFeatures availability flags (booleans coerced)', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'web_feature_status', available: 1, remote: true, teleport: 0 })
      expect(env.flat.webFeatures).toEqual({ available: true, remote: true, teleport: false })
    })
  })

  describe('web_task_list', () => {
    it('replaces the flat web-task list', () => {
      const env = makeAdapter()
      const tasks = [{ taskId: 't1', status: 'running' }]
      dispatch(env, { type: 'web_task_list', tasks })
      expect(env.flat.webTasks).toEqual(tasks)
    })

    it('defaults to an empty list when tasks is not an array', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'web_task_list' })
      expect(env.flat.webTasks).toEqual([])
    })
  })

  // notification_prefs — slice-2 RECONCILE. The app previously hand-maintained
  // a byte-identical inline Zod parse; both clients now share
  // handleNotificationPrefs. These tests pin that UNIFIED behaviour.
  describe('notification_prefs (reconciled — app dropped its inline copy)', () => {
    it('stores the validated prefs snapshot, including optional bypassCategories', () => {
      const env = makeAdapter()
      dispatch(env, {
        type: 'notification_prefs',
        prefs: {
          categories: { permission: true, activity_error: false },
          devices: {},
          quietHours: null,
          bypassCategories: ['permission'],
        },
      })
      expect(env.flat.notificationPrefs).toMatchObject({
        categories: { permission: true, activity_error: false },
        devices: {},
        bypassCategories: ['permission'],
      })
    })

    it('omits bypassCategories from stored state when the server does not send it', () => {
      const env = makeAdapter()
      dispatch(env, {
        type: 'notification_prefs',
        prefs: { categories: { permission: true }, devices: {}, quietHours: null },
      })
      const stored = env.flat.notificationPrefs as Record<string, unknown>
      expect(stored).toBeDefined()
      expect('bypassCategories' in stored).toBe(false)
    })

    it('leaves state untouched on an invalid payload', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'notification_prefs', prefs: 'not-an-object' })
      expect(env.flat.notificationPrefs).toBeUndefined()
    })
  })

  // -------------------------------------------------------------------------
  // Slice 3 — file-ops / git wrapper cases (#5653)
  //
  // These route through `adapter.getCallback`: parse the wire message, then
  // invoke the registered imperative callback. A client whose adapter has no
  // `getCallback` (the dashboard) DECLINES — `runDispatch` returns false so the
  // caller falls through to its own switch.
  // -------------------------------------------------------------------------
  describe('file-ops / git wrapper cases', () => {
    it('declines (runDispatch false) when the adapter has no getCallback', () => {
      const env = makeAdapter() // no callbacks → no getCallback method
      expect(dispatch(env, { type: 'directory_listing', path: '/a' })).toBe(false)
      expect(dispatch(env, { type: 'git_status_result' })).toBe(false)
      expect(dispatch(env, { type: 'git_commit_result' })).toBe(false)
    })

    it('owns the message (runDispatch true) when getCallback is present, even with no registered callback', () => {
      // App opted in but nothing registered for this channel → no-op, still owned.
      const env = makeAdapter({ callbacks: {} })
      expect(dispatch(env, { type: 'directory_listing', path: '/a' })).toBe(true)
      expect(dispatch(env, { type: 'git_status_result' })).toBe(true)
    })

    it('invokes directoryListing with the parsed payload', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { directoryListing: (p) => seen.push(p) } })
      expect(
        dispatch(env, {
          type: 'directory_listing',
          path: '/root',
          parentPath: '/',
          entries: [{ name: 'a' }],
        }),
      ).toBe(true)
      expect(seen).toEqual([
        { path: '/root', parentPath: '/', entries: [{ name: 'a' }], error: null, requestId: null },
      ])
    })

    it('invokes fileBrowser for file_listing', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { fileBrowser: (p) => seen.push(p) } })
      dispatch(env, { type: 'file_listing', path: '/p', entries: [], error: 'oops' })
      expect(seen).toEqual([{ path: '/p', parentPath: null, entries: [], error: 'oops' }])
    })

    it('invokes fileContent for file_content', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { fileContent: (p) => seen.push(p) } })
      dispatch(env, {
        type: 'file_content',
        path: '/f.ts',
        content: 'x',
        language: 'typescript',
        size: 1,
        truncated: true,
      })
      expect(seen).toEqual([
        { path: '/f.ts', content: 'x', language: 'typescript', size: 1, truncated: true, error: null, requestId: null },
      ])
    })

    it('invokes fileWrite for write_file_result', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { fileWrite: (p) => seen.push(p) } })
      dispatch(env, { type: 'write_file_result', path: '/f.ts' })
      expect(seen).toEqual([{ path: '/f.ts', error: null }])
    })

    it('invokes diff with only files + error', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { diff: (p) => seen.push(p) } })
      dispatch(env, { type: 'diff_result', files: [], error: null })
      expect(seen).toEqual([{ files: [], error: null }])
    })

    it('invokes gitStatus with the five-field payload', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { gitStatus: (p) => seen.push(p) } })
      dispatch(env, {
        type: 'git_status_result',
        branch: 'main',
        staged: [{ path: 'a.ts', status: 'modified' }],
        unstaged: [{ path: 'b.ts', status: 'added' }],
        untracked: ['c.ts'],
        error: null,
      })
      expect(seen).toEqual([
        {
          branch: 'main',
          staged: [{ path: 'a.ts', status: 'modified' }],
          unstaged: [{ path: 'b.ts', status: 'added' }],
          untracked: ['c.ts'],
          untrackedOutsideCwd: [],
          error: null,
        },
      ])
    })

    it('invokes gitBranches with branches + currentBranch + error', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { gitBranches: (p) => seen.push(p) } })
      dispatch(env, {
        type: 'git_branches_result',
        branches: [{ name: 'main', isCurrent: true, isRemote: false }],
        currentBranch: 'main',
      })
      expect(seen).toEqual([
        {
          branches: [{ name: 'main', isCurrent: true, isRemote: false }],
          currentBranch: 'main',
          error: null,
        },
      ])
    })

    it('routes both git_stage_result and git_unstage_result to gitStage', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { gitStage: (p) => seen.push(p) } })
      dispatch(env, { type: 'git_stage_result' })
      dispatch(env, { type: 'git_unstage_result', error: 'nope' })
      expect(seen).toEqual([{ error: null }, { error: 'nope' }])
    })

    it('invokes gitCommit with hash + message + error', () => {
      const seen: unknown[] = []
      const env = makeAdapter({ callbacks: { gitCommit: (p) => seen.push(p) } })
      dispatch(env, { type: 'git_commit_result', hash: 'abc', message: 'feat: x' })
      expect(seen).toEqual([{ hash: 'abc', message: 'feat: x', error: null }])
    })
  })

  // -------------------------------------------------------------------------
  // Slice 4 — web-task upsert (#5556)
  //
  // `web_task_created` / `web_task_updated` filter-and-append the validated task
  // into the flat `webTasks` list via `adapter.updateState`. Both clients are a
  // table HIT (no decline). A malformed task payload is a no-op.
  // -------------------------------------------------------------------------
  describe('web_task_created / web_task_updated', () => {
    it('owns the message (runDispatch true) for both create and update', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 'web_task_created', task: { taskId: 't1' } })).toBe(true)
      expect(dispatch(env, { type: 'web_task_updated', task: { taskId: 't1' } })).toBe(true)
    })

    it('appends a new task to the (empty) flat webTasks list', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'web_task_created', task: { taskId: 't1', status: 'running' } })
      expect(env.flat.webTasks).toEqual([{ taskId: 't1', status: 'running' }])
    })

    it('upserts (replaces) an existing task with the same taskId, preserving order of others', () => {
      const env = makeAdapter()
      // Pre-seed the flat list the read-modify-write upsert reads from.
      env.flat.webTasks = [
        { taskId: 't1', status: 'running' },
        { taskId: 't2', status: 'running' },
      ]
      dispatch(env, { type: 'web_task_updated', task: { taskId: 't1', status: 'completed' } })
      // t1 is dropped then re-appended at the end with its new status; t2 stays.
      expect(env.flat.webTasks).toEqual([
        { taskId: 't2', status: 'running' },
        { taskId: 't1', status: 'completed' },
      ])
    })

    it('is a no-op when the task payload is missing taskId', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'web_task_created', task: { status: 'running' } })
      expect(env.flat.webTasks).toBeUndefined()
    })

    it('is a no-op when the task payload is absent', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'web_task_updated' })
      expect(env.flat.webTasks).toBeUndefined()
    })
  })

  describe('checkpoint_restored post-restore notice (#6808)', () => {
    const cps = [{ id: 'cp-1', name: 'Before refactor' } as Checkpoint]
    beforeEach(() => clearPendingRestoreNotices())

    it("filesOnly:false stashes a 'branched' notice for the NEW session, naming the checkpoint (not 'Rewind: ...')", () => {
      const env = makeAdapter({ activeSessionId: 'old', checkpoints: cps })
      dispatch(env, {
        type: 'checkpoint_restored',
        checkpointId: 'cp-1',
        newSessionId: 'new-sid',
        name: 'Rewind: Before refactor',
        filesOnly: false,
        mode: 'both',
      })
      expect(env.switchedSessions).toEqual(['new-sid'])
      const notice = settlePendingRestoreNotice('new-sid', [])?.[0]
      expect(notice?.type).toBe('system')
      expect(notice?.content).toBe(
        'Rewound to checkpoint "Before refactor": files restored and the conversation branched into this new session',
      )
    })

    it('filesOnly:true stashes the honest "conversation not rewound" notice', () => {
      const env = makeAdapter({ activeSessionId: 'old', checkpoints: cps })
      dispatch(env, {
        type: 'checkpoint_restored',
        checkpointId: 'cp-1',
        newSessionId: 'new-sid',
        filesOnly: true,
        mode: 'both',
      })
      expect(settlePendingRestoreNotice('new-sid', [])?.[0]?.content).toContain('was not rewound')
    })

    it('a legacy payload (no mode, no filesOnly) never claims a rewind', () => {
      const env = makeAdapter({ activeSessionId: 'old', checkpoints: cps })
      dispatch(env, { type: 'checkpoint_restored', checkpointId: 'cp-1', newSessionId: 'new-sid' })
      const c = settlePendingRestoreNotice('new-sid', [])?.[0]?.content ?? ''
      expect(c).toContain('was not rewound')
      expect(c).not.toContain('branched into')
    })

    it('uses the generic checkpoint wording when the id is not in the local list', () => {
      const env = makeAdapter({ activeSessionId: 'old', checkpoints: [] })
      dispatch(env, {
        type: 'checkpoint_restored',
        checkpointId: 'gone',
        newSessionId: 'new-sid',
        filesOnly: false,
        mode: 'both',
      })
      expect(settlePendingRestoreNotice('new-sid', [])?.[0]?.content).toContain('the checkpoint')
    })

    it("a 'files' restore stashes nothing (its confirmation is appended directly)", () => {
      const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: { messages: [] } as any }, checkpoints: cps })
      dispatch(env, { type: 'checkpoint_restored', checkpointId: 'cp-1', mode: 'files', filesOnly: true, name: 'Before refactor' })
      expect(settlePendingRestoreNotice('s1', [])).toBeNull()
      expect(env.switchedSessions).toEqual([])
    })
  })

  describe('checkpoint_created / checkpoint_list (#5618 Batch 6)', () => {
    it('owns the message (runDispatch true) for both create and list', () => {
      const env = makeAdapter()
      expect(dispatch(env, { type: 'checkpoint_created', checkpoint: { id: 'cp1' } })).toBe(true)
      expect(dispatch(env, { type: 'checkpoint_list', checkpoints: [] })).toBe(true)
    })

    it('checkpoint_created appends to the (empty) flat list', () => {
      const env = makeAdapter({ activeSessionId: 's1' })
      dispatch(env, { type: 'checkpoint_created', sessionId: 's1', checkpoint: { id: 'cp1', label: 'first' } })
      expect(env.flat.checkpoints).toEqual([{ id: 'cp1', label: 'first' }])
    })

    it('checkpoint_created appends to a NON-empty prior list (read-modify-write via getCheckpoints)', () => {
      const env = makeAdapter({ activeSessionId: 's1', checkpoints: [{ id: 'cp0' } as Checkpoint] })
      dispatch(env, { type: 'checkpoint_created', sessionId: 's1', checkpoint: { id: 'cp1' } })
      expect(env.flat.checkpoints).toEqual([{ id: 'cp0' }, { id: 'cp1' }])
    })

    it('checkpoint_created is dropped for a non-active session (no flat write)', () => {
      const env = makeAdapter({ activeSessionId: 'active' })
      dispatch(env, { type: 'checkpoint_created', sessionId: 'other', checkpoint: { id: 'cp1' } })
      expect(env.flat.checkpoints).toBeUndefined()
    })

    it('checkpoint_created is a no-op when the checkpoint payload is missing/non-object', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'checkpoint_created' })
      expect(env.flat.checkpoints).toBeUndefined()
    })

    it('checkpoint_list replaces the flat list with the server array', () => {
      const env = makeAdapter({ activeSessionId: 's1', checkpoints: [{ id: 'old' } as Checkpoint] })
      dispatch(env, { type: 'checkpoint_list', sessionId: 's1', checkpoints: [{ id: 'a' }, { id: 'b' }] })
      expect(env.flat.checkpoints).toEqual([{ id: 'a' }, { id: 'b' }])
    })

    it('checkpoint_list is dropped for a non-active session', () => {
      const env = makeAdapter({ activeSessionId: 'active' })
      dispatch(env, { type: 'checkpoint_list', sessionId: 'other', checkpoints: [{ id: 'a' }] })
      expect(env.flat.checkpoints).toBeUndefined()
    })

    it('checkpoint_list is a no-op when checkpoints is not an array', () => {
      const env = makeAdapter()
      dispatch(env, { type: 'checkpoint_list' })
      expect(env.flat.checkpoints).toBeUndefined()
    })

    // The app's secondary conversation-store mirror rides on the optional
    // syncSecondaryCheckpoints hook; the dashboard omits it (flat write only).
    it('app mirror: syncSecondaryCheckpoints append on create, replace on list', () => {
      const env = makeAdapter({ activeSessionId: 's1', checkpointMirror: true })
      dispatch(env, { type: 'checkpoint_created', sessionId: 's1', checkpoint: { id: 'cp1' } })
      dispatch(env, { type: 'checkpoint_list', sessionId: 's1', checkpoints: [{ id: 'a' }] })
      expect(env.checkpointSyncs).toEqual([
        { kind: 'append', checkpoint: { id: 'cp1' } },
        { kind: 'replace', checkpoints: [{ id: 'a' }] },
      ])
    })

    it('dashboard (no mirror hook) still writes flat state and never mirrors', () => {
      const env = makeAdapter({ activeSessionId: 's1' }) // no checkpointMirror → hook absent
      dispatch(env, { type: 'checkpoint_created', sessionId: 's1', checkpoint: { id: 'cp1' } })
      expect(env.flat.checkpoints).toEqual([{ id: 'cp1' }])
      expect(env.checkpointSyncs).toEqual([])
    })
  })
})

it('preserves null replay then observed runtime identity across session switches (#8603)', () => {
  const roster = [
    { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'fable-5-1', fullId: 'claude-fable-5-1', label: 'Fable 5.1' },
  ]
  const env = makeAdapter({ activeSessionId: 'legacy', sessions: {
    legacy: { sessionId: 'legacy', messages: [], activeModel: 'stale' },
    fresh: { sessionId: 'fresh', messages: [], activeModel: 'claude-sonnet-5-5' },
  } })
  const label = () => formatActiveModelLabel(roster, env.sessions.legacy!.activeModel, 'sonnet-5-5', 'claude-sdk')
  expect(dispatch(env, { type: 'model_changed', sessionId: 'legacy', model: null })).toBe(true)
  expect(env.sessions.legacy!.activeModel).toBeNull()
  expect(label()).toBe('Provider default')
  expect(modelDisplayTarget(roster, env.sessions.legacy!.activeModel, 'sonnet-5-5', 'claude-sdk')).toBeNull()
  expect(dispatch(env, { type: 'model_changed', sessionId: 'legacy', model: 'claude-fable-5-1' })).toBe(true)
  env.setActive('fresh')
  env.setActive('legacy')
  // Auth/reconnect replay repeats the reported current model, not the registry default.
  expect(dispatch(env, { type: 'model_changed', model: 'claude-fable-5-1' })).toBe(true)
  expect(label()).toBe('Fable 5.1')
  expect(env.sessions.fresh!.activeModel).toBe('claude-sonnet-5-5')
})

describe('model_changed keeps the session-list entry in step (#8962)', () => {
  const list = [
    { sessionId: 's1', name: 'One', model: 'claude-sonnet-5-5', provider: 'claude-sdk' },
    { sessionId: 's2', name: 'Two', model: 'claude-sonnet-5-5', provider: 'claude-sdk' },
  ] as SessionInfo[]
  const roster = {
    models: [
      { id: 'sonnet-5-5', label: 'Sonnet 5.5', fullId: 'claude-sonnet-5-5' },
      { id: 'haiku', label: 'Haiku', fullId: 'claude-haiku-4-5' },
    ],
    defaultModelId: null,
  }
  const mk = (flat: Record<string, unknown> = { modelsByProvider: { 'claude-sdk': roster } }) =>
    makeAdapter({
      activeSessionId: 's1',
      sessions: {
        s1: { sessionId: 's1', messages: [], activeModel: 'sonnet-5-5' },
        s2: { sessionId: 's2', messages: [], activeModel: 'sonnet-5-5' },
      },
      sessionList: list,
      flat,
    })

  it('writes the FULL id (session_list shape) for the SHORT id the server sends', () => {
    const env = mk()
    expect(dispatch(env, { type: 'model_changed', sessionId: 's1', model: 'haiku' })).toBe(true)
    expect(env.sessions.s1!.activeModel).toBe('haiku')
    const next = env.flat.sessions as SessionInfo[]
    expect(next.find((s) => s.sessionId === 's1')!.model).toBe('claude-haiku-4-5')
    expect(next.find((s) => s.sessionId === 's2')!.model).toBe('claude-sonnet-5-5')
  })

  it('leaves the list untouched when the roster cannot resolve the alias', () => {
    const env = mk({ modelsByProvider: { 'claude-sdk': { models: [], defaultModelId: null } } })
    dispatch(env, { type: 'model_changed', sessionId: 's1', model: 'haiku' })
    expect(env.sessions.s1!.activeModel).toBe('haiku')
    expect(env.flat.sessions).toBeUndefined()
  })

  it('uses the roster id when a row has no separate fullId (codex/gemini shape)', () => {
    const codexList = [{ sessionId: 's1', name: 'One', model: 'gpt-6.1', provider: 'codex' }] as SessionInfo[]
    const env = makeAdapter({
      activeSessionId: 's1',
      sessions: { s1: { sessionId: 's1', messages: [], activeModel: 'gpt-6.1' } },
      sessionList: codexList,
      flat: { modelsByProvider: { codex: { models: [{ id: 'gpt-6.1-sol', label: 'Sol' }], defaultModelId: null } } },
    })
    dispatch(env, { type: 'model_changed', sessionId: 's1', model: 'gpt-6.1-sol' })
    expect((env.flat.sessions as SessionInfo[])[0]!.model).toBe('gpt-6.1-sol')
  })

  it('prefers an exact id match over another row whose fullId equals the alias', () => {
    const env = mk({
      modelsByProvider: {
        'claude-sdk': {
          models: [
            { id: 'opus-legacy', label: 'Old', fullId: 'opus' },
            { id: 'opus', label: 'Opus', fullId: 'claude-opus-5-5' },
          ],
          defaultModelId: null,
        },
      },
    })
    dispatch(env, { type: 'model_changed', sessionId: 's1', model: 'opus' })
    expect((env.flat.sessions as SessionInfo[]).find((s) => s.sessionId === 's1')!.model).toBe('claude-opus-5-5')
  })

  it('writes nothing to the list for an unknown session or a null model', () => {
    const env = mk()
    dispatch(env, { type: 'model_changed', sessionId: 'ghost', model: 'haiku' })
    dispatch(env, { type: 'model_changed', sessionId: 's1', model: null })
    expect(env.flat.sessions).toBeUndefined()
  })
})

describe('daemon queue departures through shared dispatch (#10147)', () => {
  for (const reason of ['interrupted', 'start_failed', 'refused']) {
    for (const snapshot of [false, true]) {
      it(`keeps a stored daemon bubble unmarked for ${snapshot ? 'snapshot' : 'live'} ${reason}`, () => {
        const messages: ChatMessage[] = [{ id: 'legacy-wake', type: 'user_input', content: 'legacy', timestamp: 1 }]
        const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: {
          sessionId: 's1', messages,
          queuedMessages: [{ clientMessageId: 'legacy-wake', text: 'internal', queuedAt: 1, status: 'confirmed', origin: 'daemon' }],
        } } })
        const frame = snapshot
          ? { type: 'outgoing_queue_snapshot', sessionId: 's1', queuedClientMessageIds: [],
              ...(reason === 'interrupted' ? { notSentClientMessageIds: ['legacy-wake'] } : { droppedNotSent: [{ clientMessageId: 'legacy-wake', reason }] }) }
          : { type: 'message_dequeued', sessionId: 's1', clientMessageId: 'legacy-wake', queueLength: 0,
              reason: reason === 'interrupted' ? 'interrupted' : 'cancelled', notSentReason: reason }
        expect(dispatch(env, frame)).toBe(true)
        expect(env.sessions.s1.queuedMessages).toEqual([])
        expect(env.sessions.s1.messages).toEqual(messages)
      })
    }
  }
})


it('an ignored same-attempt positive ack still retires the pending badge and busyReason', () => {
  const env = makeAdapter({ sessions: { s1: {
    sessionId: 's1', messages: [{ id: 'retry', type: 'user_input', content: 'hello', timestamp: 1, attempt: 1, notSent: 'refused' }],
    busyReason: 'turn', backgroundShellCount: 0,
    queuedMessages: [{ clientMessageId: 'retry', text: 'hello', queuedAt: 1, status: 'pending', busyReasonSetToTurn: true }],
    inputDeliveries: { retry: { clientMessageId: 'retry', sessionId: 's1', attempt: 1, status: 'rejected', delivery: 'not_dispatched',
      retrySafe: false, pendingContextItemIds: [], updatedAt: 1 } },
  } } })
  dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'retry', attempt: 1,
    status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process' })
  expect(env.sessions.s1.queuedMessages).toEqual([])
  expect(env.sessions.s1.busyReason).toBe(null)
  expect(env.sessions.s1.messages[0].notSent).toBe('refused')
})

it('an invalid ack cannot change a refused bubble or consume its pending badge', () => {
  const env = makeAdapter({ sessions: { s1: {
    sessionId: 's1', messages: [{ id: 'retry', type: 'user_input', content: 'hello', timestamp: 1, attempt: 1, notSent: 'refused' }],
    busyReason: 'turn', queuedMessages: [{ clientMessageId: 'retry', text: 'hello', queuedAt: 1, status: 'pending', busyReasonSetToTurn: true }],
    inputDeliveries: { retry: { clientMessageId: 'retry', sessionId: 's1', attempt: 1, status: 'rejected', delivery: 'not_dispatched',
      retrySafe: false, pendingContextItemIds: [], updatedAt: 1 } },
  } } })
  const before = env.sessions.s1
  dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'retry', attempt: 2,
    status: 'accepted', delivery: 'invalid', retrySafe: false, dedupScope: 'process' })
  expect(env.sessions.s1.messages).toBe(before.messages)
  expect(env.sessions.s1.queuedMessages).toBe(before.queuedMessages)
  expect(env.sessions.s1.busyReason).toBe(before.busyReason)
})


describe('exact uncertain delivery resolution (#10354)', () => {
  const user = (id: string): ChatMessage => ({ id, type: 'user_input', content: id, timestamp: 1 })
  const ack = (env: ReturnType<typeof makeAdapter>, id: string, reason = 'turn_start_uncertain') => dispatch(env, {
    type: 'input_ack', sessionId: 's1', clientMessageId: id, attempt: 1, status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason,
  })
  function seed(provisional = false) {
    const env = makeAdapter({ activeSessionId: 's1', sessions: { s1: {
      sessionId: 's1', messages: [user('old'), { id: 'old-response', type: 'response', content: 'old reply', timestamp: 2 }, user('new'), makeThinkingPlaceholder()],
      streamingMessageId: 'pending', pendingClientMessageId: 'new', queuedMessages: [],
    } } })
    ack(env, 'old')
    ack(env, 'new', provisional ? 'admission_pending' : 'turn_start_uncertain')
    return env
  }
  const records = (env: ReturnType<typeof seed>) => env.sessions.s1.inputDeliveries as import('./input-delivery').InputDeliveryMap
  for (const type of ['stream_start', 'stream_delta', 'tool_start', 'result', 'session_stopped', 'server_error', 'message']) {
    it(`uncorrelated ${type} cannot resolve a final uncertain send`, () => {
      const env = seed()
      dispatch(env, { type, sessionId: 's1', messageId: 'unseen-old-item', messageType: 'response', content: 'late', delta: 'late', message: 'error' })
      expect(isDeliveryUncertain(records(env).new)).toBe(true)
      dispatch(env, { type: 'stream_start', sessionId: 's1', messageId: 'new-response', clientMessageId: 'new' })
      expect(isDeliveryUncertain(records(env).new)).toBe(false)
      expect(isDeliveryUncertain(records(env).old)).toBe(true)
      expect(records(env).new.retrySafe).toBe(false)
    })
  }
  for (const provisional of [false, true]) {
    it(`an unseen older response rendered after the new bubble cannot earn resolution (provisional=${provisional})`, () => {
      const env = seed(provisional)
      dispatch(env, { type: 'stream_start', sessionId: 's1', messageId: 'old-response-2' })
      // The platform handler appends the old turn's new item AFTER the newer optimistic bubble.
      env.sessions.s1.messages.push({ id: 'old-response-2', type: 'response', content: '', timestamp: 3 })
      dispatch(env, { type: 'stream_delta', sessionId: 's1', messageId: 'old-response-2', delta: 'old reply' })
      expect(records(env).new.uncertainResolved).toBeUndefined()
      ack(env, 'new')
      expect(isDeliveryUncertain(records(env).new)).toBe(true)
    })
  }
  it('thinkingPrecedes and known response positions are never delivery evidence', () => {
    const env = seed(true)
    env.sessions.s1.messages.push({ id: 'response-after-new', type: 'response', content: 'old continuation', timestamp: 4 })
    dispatch(env, { type: 'stream_start', sessionId: 's1', messageId: 'thinking-after-new', thinking: true, thinkingPrecedes: { kind: 'response', messageId: 'response-after-new' } })
    expect(records(env).new.uncertainResolved).toBeUndefined()
    ack(env, 'new')
    expect(isDeliveryUncertain(records(env).new)).toBe(true)
  })
  it('a live exact id resolves only its own provisional record and survives the same-attempt final ack', () => {
    const env = seed(true)
    dispatch(env, { type: 'stream_start', sessionId: 's1', messageId: 'response', clientMessageId: 'new' })
    expect(records(env).new.uncertainResolved).toBe(true)
    expect(records(env).old.uncertainResolved).toBeUndefined()
    ack(env, 'new')
    expect(isDeliveryUncertain(records(env).new)).toBe(false)
    expect(records(env).new.retrySafe).toBe(false)
  })
  for (const idle of [{ type: 'agent_idle' }, { type: 'session_activity', isBusy: false }]) {
    it(`${idle.type} cannot resolve final or provisional uncertainty, even with a client id`, () => {
      const env = seed(true)
      dispatch(env, { sessionId: 's1', clientMessageId: 'new', ...idle })
      expect(isDeliveryUncertain(records(env).old)).toBe(true)
      expect(records(env).new.uncertainResolved).toBeUndefined()
      ack(env, 'new')
      expect(isDeliveryUncertain(records(env).new)).toBe(true)
      dispatch(env, { sessionId: 's1', ...idle })
      expect(isDeliveryUncertain(records(env).new)).toBe(true)
      dispatch(env, { type: 'result', sessionId: 's1', clientMessageId: 'new' })
      expect(isDeliveryUncertain(records(env).new)).toBe(false)
      expect(records(env).new.retrySafe).toBe(false)
    })
  }
  for (const replay of [{ historySeq: 1 }, { replayed: true }]) {
    it(`replayed result resolves only its exact send (${JSON.stringify(replay)})`, () => {
      const env = seed()
      for (const clientMessageId of [undefined, 'peer']) {
        dispatch(env, { type: 'result', sessionId: 's1', messageId: 'response', clientMessageId, ...replay })
        expect(isDeliveryUncertain(records(env).old)).toBe(true)
        expect(isDeliveryUncertain(records(env).new)).toBe(true)
      }
      dispatch(env, { type: 'result', sessionId: 's1', messageId: 'response', clientMessageId: 'old', attempt: 1, ...replay })
      expect(isDeliveryUncertain(records(env).old)).toBe(false)
      expect(isDeliveryUncertain(records(env).new)).toBe(true)
      const resolved = records(env).old
      ack(env, 'old')
      dispatch(env, { type: 'agent_idle', sessionId: 's1', ...replay })
      dispatch(env, { type: 'result', sessionId: 's1', messageId: 'response', ...replay })
      expect(records(env).old.uncertainResolved).toBe(true)
      expect(records(env).old.retrySafe).toBe(resolved.retrySafe)
      expect(isDeliveryUncertain(records(env).new)).toBe(true)
    })
  }
  for (const replay of [{ historySeq: 1 }, { replayed: true }]) {
    it(`dispatch protects a reused id but accepts replayed stream_start (${JSON.stringify(replay)})`, () => {
      const env = seed()
      dispatch(env, { type: 'input_ack', sessionId: 's1', clientMessageId: 'new', attempt: 2,
        status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process' })
      for (const attempt of [1, undefined]) {
        dispatch(env, { type: 'result', sessionId: 's1', clientMessageId: 'new', attempt, ...replay })
        expect(isDeliveryUncertain(records(env).new)).toBe(true)
      }
      dispatch(env, { type: 'stream_start', sessionId: 's1', clientMessageId: 'new', messageId: 'response', ...replay })
      expect(isDeliveryUncertain(records(env).new)).toBe(false)
      expect(isDeliveryUncertain(records(env).old)).toBe(true)
    })
  }
  it('an acknowledgement never resolves itself, and Stop before the deadline shows no note', () => {
    const env = seed()
    expect(isDeliveryUncertain(records(env).new)).toBe(true)
    ack(env, 'new', 'stopped_before_ack')
    expect(isDeliveryUncertain(records(env).new)).toBe(false)
    dispatch(env, { type: 'agent_idle', sessionId: 's1' })
    expect(records(env).new.uncertainResolved).toBeUndefined()
  })
  it('keeps the per-delta non-allocating early exit', () => {
    const env = seed()
    env.sessions.s1.inputDeliveries = {}
    const NativeSet = globalThis.Set
    let allocations = 0
    vi.stubGlobal('Set', class extends NativeSet {
      constructor(values?: readonly unknown[] | null) { super(values); allocations++ }
    })
    try {
      for (let i = 0; i < 10; i++) dispatch(env, { type: 'stream_delta', sessionId: 's1', messageId: 'response', delta: 'hi' })
    } finally { vi.unstubAllGlobals() }
    expect(allocations).toBe(0)
  })
})


describe('principal_created owner notice', () => {
  const event = { type: 'principal_created', label: 'codex', scope: 'observe', cwdCount: 1, sessionCount: 0, expiresAt: 1_800_000_000_000 }
  const message = `New agent sign-in: codex, Watch, 1 folder, until ${new Date(event.expiresAt).toLocaleString()}`
  it('shows exactly one dashboard notice, ignores unknown fields, and leaves conversations untouched', () => {
    const env = makeAdapter({ infoToast: true })
    const alert = vi.spyOn(env.adapter, 'alert')
    expect(dispatch(env, { ...event, futureField: 'ignored' })).toBe(true)
    expect(env.infoNotifications).toEqual([message])
    expect(alert).not.toHaveBeenCalled()
    expect(env.addedMessages).toEqual([])
    expect(env.sessions).toEqual({})
  })
  it('uses the existing app alert once and includes plural folders and sessions', () => {
    const env = makeAdapter()
    const alert = vi.spyOn(env.adapter, 'alert')
    expect(dispatch(env, { ...event, cwdCount: 2, sessionCount: 1 })).toBe(true)
    expect(alert).toHaveBeenCalledExactlyOnceWith('New agent sign-in', `New agent sign-in: codex, Watch, 2 folders, 1 session, until ${new Date(event.expiresAt).toLocaleString()}`)
    expect(env.addedMessages).toEqual([])
  })
  it('ignores malformed notices without surfacing partial text', () => {
    for (const patch of [{ label: '../codex' }, { scope: 'drive' }, { cwdCount: -1 }, { sessionCount: 1.5 }, { expiresAt: -1 }]) {
      const env = makeAdapter({ infoToast: true })
      const alert = vi.spyOn(env.adapter, 'alert')
      dispatch(env, { ...event, ...patch })
      expect(env.infoNotifications).toEqual([])
      expect(alert).not.toHaveBeenCalled()
    }
  })
})
