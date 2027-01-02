/**
 * #3188 — auto-evaluator (rewrite / clarify) message-handler tests.
 *
 * The pre-existing message-handler.test.ts only covers the manual
 * `evaluate_draft_result` round-trip. These tests cover the broadcast
 * events fired by the auto-evaluator hook (#3186) when a session has
 * `promptEvaluator: true`:
 *
 *  - `evaluator_rewrite` — push a `system` ChatMessage carrying the
 *    rewrite metadata so ChatView can render the explanation banner.
 *  - `evaluator_clarify` — set `pendingEvaluatorClarify` on the session
 *    so the inline clarify prompt block renders above InputBar.
 *
 * Replay safety: receiving the same `evaluatorIterationId` twice (live
 * broadcast then localStorage-cache replay via `sessionMessagesKey`,
 * or duplicate broadcast) must NOT insert a duplicate banner or reset
 * clarify state.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('./crypto', () => ({
  createKeyPair: vi.fn(() => ({ publicKey: 'mock-pub', secretKey: 'mock-sec' })),
  deriveSharedKey: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  generateConnectionSalt: vi.fn(() => 'mock-salt'),
  deriveConnectionKey: vi.fn(() => new Uint8Array(32)),
  DIRECTION_CLIENT: 0,
  DIRECTION_SERVER: 1,
}))

vi.mock('./persistence', () => ({
  clearPersistedSession: vi.fn(),
}))

import {
  handleMessage,
  clarifyAnsweredInHistory,
  setStore,
  clearDeltaBuffers,
  clearPermissionSplits,
  stopHeartbeat,
  resetReplayFlags,
} from './message-handler'
// @ts-expect-error server modules have no declarations
import { inputHandlers, buildHistoryText } from '../../../server/src/handlers/input-handlers.js'
// @ts-expect-error server test helpers have no declarations
import { createMockSession, nsCtx } from '../../../server/tests/test-helpers.js'
import { resetReplayReconcile } from '@chroxy/store-core'
import { createEmptySessionState } from './utils'
import type { ChatMessage, ConnectionState, SessionState } from './types'

function createMockStore(initial: Partial<ConnectionState>) {
  let state = initial as ConnectionState
  return {
    getState: () => state,
    setState: (s: Partial<ConnectionState> | ((prev: ConnectionState) => Partial<ConnectionState>)) => {
      const patch = typeof s === 'function' ? s(state) : s
      state = { ...state, ...patch }
    },
  }
}

function createMockSocket(): WebSocket {
  return {
    send: vi.fn(),
    close: vi.fn(),
    readyState: WebSocket.OPEN,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as WebSocket
}

function baseStateWithSession(
  sessionId: string,
  overrides: Partial<SessionState> = {},
): Partial<ConnectionState> {
  return {
    connectionPhase: 'connected',
    socket: null,
    sessions: [],
    activeSessionId: sessionId,
    sessionStates: { [sessionId]: { ...createEmptySessionState(), ...overrides } },
    messages: [],
    myClientId: 'client-1',
    terminalBuffer: '',
    terminalRawBuffer: '',
    serverErrors: [],
    addServerError: () => {},
    appendTerminalData: () => {},
    serverProtocolVersion: null,
  } as unknown as Partial<ConnectionState>
}

describe('dashboard message-handler — auto-evaluator (#3188)', () => {
  let store: ReturnType<typeof createMockStore>
  let mockSocket: WebSocket
  const ctx = () => ({
    url: 'wss://t',
    token: 'tok',
    socket: mockSocket,
    isReconnect: false,
    silent: false,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    clearDeltaBuffers()
    clearPermissionSplits()
    mockSocket = createMockSocket()
    store = createMockStore(baseStateWithSession('s1'))
    setStore(store)
  })

  afterEach(() => {
    stopHeartbeat()
    clearDeltaBuffers()
    clearPermissionSplits()
    resetReplayFlags()
  })

  describe('evaluator_rewrite', () => {
    it('inserts a system ChatMessage with rewrite evaluator metadata', () => {
      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's1',
        originalDraft: 'fix it',
        rewritten: 'Please fix the failing test in foo.js',
        reasoning: 'Original was too vague.',
        evaluatorIterationId: 'iter-abc-1',
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.messages).toHaveLength(1)
      const sysMsg = session.messages[0]!
      expect(sysMsg.type).toBe('system')
      expect(sysMsg.evaluator).toBeDefined()
      expect(sysMsg.evaluator?.kind).toBe('rewrite')
      expect(sysMsg.evaluator?.evaluatorIterationId).toBe('iter-abc-1')
      expect(sysMsg.evaluator?.originalDraft).toBe('fix it')
      expect(sysMsg.evaluator?.rewritten).toBe('Please fix the failing test in foo.js')
      expect(sysMsg.evaluator?.reasoning).toBe('Original was too vague.')
      // Banner-summary content drives the collapsed-state label.
      expect(sysMsg.content).toContain('rewritten')
    })

    it('routes to the targeted session, not just the active one', () => {
      // Two sessions: active=s1, rewrite payload targets s2.
      const s2 = createEmptySessionState()
      store.setState((prev: any) => ({
        sessionStates: { ...prev.sessionStates, s2 },
      }))

      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's2',
        originalDraft: 'do it',
        rewritten: 'Run the linter on src/',
        reasoning: 'specified target',
        evaluatorIterationId: 'iter-s2-1',
      }, ctx() as any)

      const states = (store.getState() as any).sessionStates as Record<string, SessionState>
      expect(states.s1!.messages).toEqual([])
      expect(states.s2!.messages).toHaveLength(1)
      expect(states.s2!.messages[0]!.evaluator?.evaluatorIterationId).toBe('iter-s2-1')
    })

    it('dedupes by evaluatorIterationId on replay (no duplicate banner)', () => {
      const event = {
        type: 'evaluator_rewrite',
        sessionId: 's1',
        originalDraft: 'fix it',
        rewritten: 'Please fix the failing test in foo.js',
        reasoning: 'too vague',
        evaluatorIterationId: 'iter-dup-1',
      }
      handleMessage(event, ctx() as any)
      handleMessage(event, ctx() as any) // simulate localStorage-cache replay (sessionMessagesKey)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.messages).toHaveLength(1)
    })

    it('clears any stale pendingEvaluatorClarify when a new rewrite verdict lands', () => {
      // Prime: clarify is pending from a prior round-trip.
      store.setState((prev: any) => ({
        sessionStates: {
          ...prev.sessionStates,
          s1: {
            ...prev.sessionStates.s1,
            pendingEvaluatorClarify: {
              evaluatorIterationId: 'iter-prior',
              evaluatorIteration: 1,
              originalDraft: 'fix',
              clarification: 'which file?',
              reasoning: '',
            },
          },
        },
      }))

      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's1',
        originalDraft: 'fix it',
        rewritten: 'Please fix foo.js',
        reasoning: '',
        evaluatorIterationId: 'iter-new',
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.messages).toHaveLength(1)
      expect(session.pendingEvaluatorClarify).toBeNull()
    })

    it('drops the event when required fields are missing', () => {
      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's1',
        // missing originalDraft + rewritten
        evaluatorIterationId: 'iter-bad-1',
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.messages).toEqual([])
    })

    it('drops the event when the targeted session does not exist', () => {
      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 'session-that-does-not-exist',
        originalDraft: 'x',
        rewritten: 'y',
        reasoning: 'z',
        evaluatorIterationId: 'iter-x',
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.messages).toEqual([])
    })
  })

  describe('evaluator_clarify', () => {
    it('sets pendingEvaluatorClarify with iteration counter and question', () => {
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'fix it',
        clarification: 'Which file?',
        reasoning: 'Draft does not specify a file.',
        evaluatorIterationId: 'iter-c1',
        evaluatorIteration: 1,
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify).toBeDefined()
      expect(session.pendingEvaluatorClarify!.evaluatorIteration).toBe(1)
      expect(session.pendingEvaluatorClarify!.clarification).toBe('Which file?')
      expect(session.pendingEvaluatorClarify!.originalDraft).toBe('fix it')
      expect(session.pendingEvaluatorClarify!.reasoning).toBe('Draft does not specify a file.')
      expect(session.pendingEvaluatorClarify!.evaluatorIterationId).toBe('iter-c1')
    })

    it('renders Iteration 2/3 and 3/3 transparency for subsequent rounds', () => {
      // Round 2.
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'still vague',
        clarification: 'Which directory?',
        reasoning: 'still vague',
        evaluatorIterationId: 'iter-c2',
        evaluatorIteration: 2,
      }, ctx() as any)

      let session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify!.evaluatorIteration).toBe(2)

      // Round 3 (server's max).
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'still vague',
        clarification: 'I still cannot tell — which file?',
        reasoning: 'final attempt',
        evaluatorIterationId: 'iter-c3',
        evaluatorIteration: 3,
      }, ctx() as any)

      session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify!.evaluatorIteration).toBe(3)
      expect(session.pendingEvaluatorClarify!.evaluatorIterationId).toBe('iter-c3')
    })

    it('does NOT push a banner system message — clarify state is transient', () => {
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'x',
        clarification: 'y',
        reasoning: 'z',
        evaluatorIterationId: 'iter-c1',
        evaluatorIteration: 1,
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      // No system message — only the persisted rewrite banner adds one.
      expect(session.messages).toEqual([])
    })

    it('dedupes a duplicate broadcast for the same evaluatorIterationId', () => {
      const event = {
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'fix',
        clarification: 'which file?',
        reasoning: 'vague',
        evaluatorIterationId: 'iter-dup-c',
        evaluatorIteration: 1,
      }
      handleMessage(event, ctx() as any)
      const first = (store.getState() as any).sessionStates.s1.pendingEvaluatorClarify
      handleMessage(event, ctx() as any)
      const second = (store.getState() as any).sessionStates.s1.pendingEvaluatorClarify
      // Reference unchanged — handler short-circuited on the dedup check.
      expect(second).toBe(first)
    })

    it('drops the event when evaluatorIteration is not a positive integer', () => {
      // 0 violates the schema (1-based) — defensive.
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'x',
        clarification: 'y',
        reasoning: '',
        evaluatorIterationId: 'iter-bad',
        evaluatorIteration: 0,
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify).toBeNull()
    })

    it('drops the event when targeted session does not exist', () => {
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 'no-such-session',
        originalDraft: 'x',
        clarification: 'y',
        reasoning: 'z',
        evaluatorIterationId: 'iter-x',
        evaluatorIteration: 1,
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify).toBeNull()
    })
  })

  describe('replay safety — system message survives reconnect', () => {
    it('a rewrite system message replayed via session messages still renders only once', () => {
      // First arrival: live broadcast.
      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's1',
        originalDraft: 'fix it',
        rewritten: 'Run lint on src/',
        reasoning: '',
        evaluatorIterationId: 'iter-replay-1',
      }, ctx() as any)
      const before = (store.getState() as any).sessionStates.s1.messages as ChatMessage[]
      expect(before).toHaveLength(1)

      // Simulate reconnect: handler called again with the same event id
      // (e.g. the cached system message is replayed from the per-session
      // localStorage cache, and the live event arrives a second time
      // too).
      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's1',
        originalDraft: 'fix it',
        rewritten: 'Run lint on src/',
        reasoning: '',
        evaluatorIterationId: 'iter-replay-1',
      }, ctx() as any)

      const after = (store.getState() as any).sessionStates.s1.messages as ChatMessage[]
      expect(after).toHaveLength(1)
      expect(after[0]!.evaluator?.evaluatorIterationId).toBe('iter-replay-1')
    })
  })

  // #3647 — The dedupe test above only exercises handler-level dedup within a
  // single store lifecycle. In production, reconnect replay does NOT re-fire
  // through `handleMessage` — `loadSavedConnection` reads the cached system
  // message straight out of `localStorage` via `loadAllSessionMessages` and
  // pushes it into `sessionStates[id].messages` directly. So the dedup that
  // matters on reconnect is "the `evaluator` metadata round-trips cleanly
  // through JSON.stringify/parse, and a follow-up live `evaluator_rewrite`
  // for the same iteration id does NOT double-insert the banner".
  //
  // This test pins that contract using the REAL persistence helpers
  // (`persistSessionMessages` + `loadSessionMessages`), not a JSON.stringify
  // simulation. The persistence module is mocked at the top of this file for
  // the rest of the suite, so we pull in the real implementation via
  // `vi.importActual` here. The goal: catch a regression where someone adds a
  // new field to the rewrite banner that doesn't survive JSON serialization
  // (e.g. a Function, undefined, Date that gets coerced to string).
  describe('localStorage round-trip: rewrite banner survives a real persist + rehydrate cycle (#3647)', () => {
    it('round-trips through localStorage and dedupes a follow-up live event', async () => {
      // Pull the real persistence helpers, bypassing the file-level vi.mock.
      const realPersistence = await vi.importActual<typeof import('./persistence')>('./persistence')
      const {
        persistSessionMessages,
        loadSessionMessages,
        flushPendingWrites,
        _resetForTesting,
      } = realPersistence

      // Reset module-level debounce + scope state from any prior test in this run.
      _resetForTesting()

      // 1. Fire the live event so the handler pushes the system banner.
      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's1',
        originalDraft: 'fix it',
        rewritten: 'Run lint on src/',
        reasoning: 'too vague',
        evaluatorIterationId: 'iter-roundtrip-1',
      }, ctx() as any)

      const liveSession = (store.getState() as any).sessionStates.s1 as SessionState
      expect(liveSession.messages).toHaveLength(1)
      const liveBanner = liveSession.messages[0]!
      expect(liveBanner.type).toBe('system')
      expect(liveBanner.evaluator?.kind).toBe('rewrite')

      // 2. Persist via the REAL helper (debounced — flush to land it now).
      persistSessionMessages('s1', liveSession.messages)
      flushPendingWrites()

      // Sanity: the raw localStorage entry is a JSON-encoded array. Key
      // format mirrors `sessionMessagesKey` — `chroxy_persist_messages_<id>`
      // when no server scope is set (the default in this suite).
      const rawKey = `chroxy_persist_messages_s1`
      const rawValue = localStorage.getItem(rawKey)
      expect(rawValue).not.toBeNull()
      expect(rawValue!.startsWith('[')).toBe(true)

      // 3. Simulate reconnect: clear in-memory state, then recreate the store
      //    as if the page just (re)loaded with no session state in memory.
      mockSocket = createMockSocket()
      store = createMockStore(baseStateWithSession('s1'))
      setStore(store)
      resetReplayFlags()
      const reconnected = (store.getState() as any).sessionStates.s1 as SessionState
      expect(reconnected.messages).toEqual([])

      // 4. Rehydrate from localStorage via the REAL load helper. This is the
      //    path `loadSavedConnection` takes — direct read, no handler.
      const rehydrated = loadSessionMessages('s1')
      expect(rehydrated).toHaveLength(1)
      const rehydratedBanner = rehydrated[0]!

      // 5. The system message + evaluator metadata round-trip cleanly.
      //    These assertions are the contract that catches a regression where
      //    a non-serializable field (Function, undefined, Date) gets added.
      expect(rehydratedBanner.id).toBe(liveBanner.id)
      expect(rehydratedBanner.type).toBe('system')
      expect(rehydratedBanner.content).toBe(liveBanner.content)
      expect(rehydratedBanner.timestamp).toBe(liveBanner.timestamp)
      expect(rehydratedBanner.evaluator).toBeDefined()
      expect(rehydratedBanner.evaluator?.kind).toBe('rewrite')
      expect(rehydratedBanner.evaluator?.evaluatorIterationId).toBe('iter-roundtrip-1')
      expect(rehydratedBanner.evaluator?.originalDraft).toBe('fix it')
      expect(rehydratedBanner.evaluator?.rewritten).toBe('Run lint on src/')
      expect(rehydratedBanner.evaluator?.reasoning).toBe('too vague')
      // Deep-equal the evaluator block to pin the full shape (catches a new
      // field that gets dropped or coerced by JSON.stringify).
      expect(rehydratedBanner.evaluator).toEqual(liveBanner.evaluator)

      // 6. Push the rehydrated message into the fresh store — this is what
      //    `loadSavedConnection` does after `loadAllSessionMessages`.
      store.setState((prev: any) => ({
        sessionStates: {
          ...prev.sessionStates,
          s1: { ...prev.sessionStates.s1, messages: rehydrated },
        },
      }))

      // 7. The live `evaluator_rewrite` arrives again post-reconnect (e.g. the
      //    server replays it on resync). Dedup by `evaluatorIterationId` must
      //    still work against the rehydrated banner — no double-insert.
      handleMessage({
        type: 'evaluator_rewrite',
        sessionId: 's1',
        originalDraft: 'fix it',
        rewritten: 'Run lint on src/',
        reasoning: 'too vague',
        evaluatorIterationId: 'iter-roundtrip-1',
      }, ctx() as any)

      const final = (store.getState() as any).sessionStates.s1 as SessionState
      expect(final.messages).toHaveLength(1)
      expect(final.messages[0]!.evaluator?.evaluatorIterationId).toBe('iter-roundtrip-1')

      // Cleanup module-level state so the next test starts fresh.
      _resetForTesting()
    })
  })

  // #3188 — pendingEvaluatorClarify lifecycle hardening (Copilot review on PR #3643).
  // The clarify prompt must drop on:
  //   - cross-client user_input echo (a remote client answered)
  // and stay PUT on:
  //   - failed local send (queue full, etc.) — covered by sendInput tests
  describe('pendingEvaluatorClarify lifecycle', () => {
    it('clears pendingEvaluatorClarify when a remote client answers (user_input echo)', () => {
      // Set up a pending clarify on s1.
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'remove it',
        clarification: 'Which file?',
        reasoning: 'Ambiguous.',
        evaluatorIterationId: 'iter-1',
        evaluatorIteration: 1,
      }, ctx() as any)
      let session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify).toBeDefined()

      // Simulate a remote client (different clientId) answering.
      handleMessage({
        type: 'user_input',
        sessionId: 's1',
        clientId: 'other-client',
        text: 'src/utils.js',
        messageId: 'remote-1',
        timestamp: Date.now(),
      }, ctx() as any)

      session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify).toBeNull()
    })

    it('does NOT clear pendingEvaluatorClarify when the echo is from this client (no-op)', () => {
      // sharedUserInput skips echoes from the local clientId — that path
      // is covered by the existing user_input handler test. Here we just
      // pin that the clarify clear is gated behind sharedUserInput's
      // null-result short-circuit.
      handleMessage({
        type: 'evaluator_clarify',
        sessionId: 's1',
        originalDraft: 'remove it',
        clarification: 'Which file?',
        reasoning: 'Ambiguous.',
        evaluatorIterationId: 'iter-2',
        evaluatorIteration: 1,
      }, ctx() as any)

      // myClientId in baseStateWithSession is 'client-1'; emit a
      // user_input echo from the same id — sharedUserInput returns null,
      // handler returns early, pendingEvaluatorClarify is preserved.
      handleMessage({
        type: 'user_input',
        sessionId: 's1',
        clientId: 'client-1',
        text: 'self-echo',
        messageId: 'self-1',
        timestamp: Date.now(),
      }, ctx() as any)

      const session = (store.getState() as any).sessionStates.s1 as SessionState
      expect(session.pendingEvaluatorClarify).toBeDefined()
      expect(session.pendingEvaluatorClarify?.evaluatorIterationId).toBe('iter-2')
    })
  })
})

// #10392: the input echo reaches only the session's viewers, so a client that
// left the session learns from the replay that the held draft was answered.
describe('evaluator clarify card after a replay (#10392)', () => {
  let store: ReturnType<typeof createMockStore>
  const draft = { messageType: 'user_input', content: 'fix it', messageId: 'u1', attempt: 2 }

  const ctx = () => ({
    url: 'wss://test',
    token: 'tok',
    isReconnect: false,
    silent: false,
    socket: createMockSocket(),
  })

  beforeEach(() => {
    store = createMockStore(baseStateWithSession('s1'))
    setStore(store)
    clearDeltaBuffers()
    clearPermissionSplits()
    resetReplayFlags()
    resetReplayReconcile()
    handleMessage({
      type: 'evaluator_clarify',
      sessionId: 's1',
      messageId: 'u1',
      attempt: 2,
      originalDraft: 'fix it',
      clarification: 'Which file?',
      reasoning: '',
      evaluatorIterationId: 'iter-replay',
      evaluatorIteration: 1,
    }, ctx() as any)
  })

  afterEach(() => {
    stopHeartbeat()
    resetReplayFlags()
    resetReplayReconcile()
  })

  function replay(entries: Record<string, unknown>[], fullHistory = true, duringReplay = () => {}) {
    handleMessage({ type: 'history_replay_start', sessionId: 's1', fullHistory }, ctx() as any)
    entries.forEach((entry, i) => {
      handleMessage({ type: 'message', sessionId: 's1', timestamp: i + 1, historySeq: i + 1, ...entry }, ctx() as any)
    })
    duringReplay()
    handleMessage({ type: 'history_replay_end', sessionId: 's1' }, ctx() as any)
    return (store.getState() as any).sessionStates.s1 as SessionState
  }

  it('is cleared by a later human input in the history', () => {
    const session = replay([draft, { messageType: 'user_input', content: 'src/a.ts', messageId: 'u2' }])
    expect(session.messages.map((m) => m.id)).toEqual(['u1', 'u2'])
    expect(session.pendingEvaluatorClarify).toBeNull()
  })

  it('stays when the held draft is the last input', () => {
    const earlier = { messageType: 'user_input', content: 'hello', messageId: 'u0' }
    expect(replay([earlier, draft]).pendingEvaluatorClarify).not.toBeNull()
  })

  it('stays when only a daemon turn or an unsent follow-up comes later', () => {
    const session = replay([
      draft,
      { messageType: 'user_input', content: 'CI finished', messageId: 'chroxy-ci-wake-mjtx0000-1', source: 'daemon' },
      { messageType: 'user_input', content: 'never sent', messageId: 'u3', notSentReason: 'interrupted' },
    ])
    expect(session.pendingEvaluatorClarify).not.toBeNull()
  })

  it('stays when the history does not hold the draft', () => {
    const session = replay([{ messageType: 'user_input', content: 'something else', messageId: 'u9' }])
    expect(session.pendingEvaluatorClarify).not.toBeNull()
  })

  it('retains the held identity in pending state', () => {
    expect(store.getState().sessionStates.s1!.pendingEvaluatorClarify).toMatchObject({ messageId: 'u1', attempt: 2 })
  })

  it('clears a reply with identical text using the held identity', () => {
    expect(replay([draft, { ...draft, messageId: 'u2', attempt: 3 }]).pendingEvaluatorClarify).toBeNull()
  })

  it.each([[1, 0], [0, 1], [1, 1]])('clears a reply after an annotated draft (%i attachments, %i context)', (files, context) => {
    const annotated = { ...draft, content: buildHistoryText('fix it', files, context) }
    expect(replay([annotated, { ...draft, messageId: 'u2', attempt: 3, content: 'src/a.ts' }]).pendingEvaluatorClarify).toBeNull()
  })

  it('does not borrow an old matching text or a different admission attempt as the anchor', () => {
    const session = replay([
      { ...draft, messageId: 'old-draft', attempt: 1 },
      { ...draft, messageId: 'old-answer', content: 'src/a.ts', attempt: 1 },
      { ...draft, attempt: 1 },
    ])
    expect(session.pendingEvaluatorClarify).not.toBeNull()
  })

  it('keeps the card when only a different admission attempt is in history', () => {
    expect(replay([
      { ...draft, attempt: 1 },
      { ...draft, messageId: 'u2', attempt: 3, content: 'src/a.ts' },
    ]).pendingEvaluatorClarify).not.toBeNull()
  })

  it('keeps an unanswered annotated draft after older matching text and an answer', () => {
    const session = replay([
      { ...draft, messageId: 'old-draft' },
      { ...draft, messageId: 'old-answer', content: 'src/a.ts' },
      { ...draft, content: buildHistoryText('fix it', 1, 1) },
    ])
    expect(session.pendingEvaluatorClarify).not.toBeNull()
  })

  it('keeps an evicted anchor even with matching text and a retained human reply', () => {
    expect(replay([
      { ...draft, messageId: 'different-draft' },
      { ...draft, messageId: 'u2', content: 'src/a.ts' },
    ]).pendingEvaluatorClarify).not.toBeNull()
  })

  it('keeps an old-server card without an input identity', () => {
    const pending = store.getState().sessionStates.s1!.pendingEvaluatorClarify!
    delete pending.messageId
    delete pending.attempt
    expect(replay([draft, { ...draft, messageId: 'u2', content: 'src/a.ts' }]).pendingEvaluatorClarify).not.toBeNull()
  })

  it.each([
    { messageId: 42, attempt: '2' },
    { messageId: '', attempt: 0 },
    { messageId: undefined, attempt: 1.5 },
    { messageId: undefined, attempt: Number.MAX_SAFE_INTEGER + 1 },
  ])('ignores malformed optional held identity %j', (identity) => {
    handleMessage({
      type: 'evaluator_clarify', sessionId: 's1', originalDraft: 'fix it',
      clarification: 'Which file?', reasoning: '', evaluatorIteration: 1,
      evaluatorIterationId: 'invalid-identity', ...identity,
    }, ctx() as any)
    const pending = store.getState().sessionStates.s1!.pendingEvaluatorClarify!
    expect(pending.messageId).toBeUndefined()
    expect(pending.attempt).toBeUndefined()
    expect(replay([draft, { ...draft, messageId: 'u2' }]).pendingEvaluatorClarify).not.toBeNull()
  })

  it('supports an identity without the optional attempt', () => {
    delete store.getState().sessionStates.s1!.pendingEvaluatorClarify!.attempt
    expect(replay([draft, { ...draft, messageId: 'u2' }]).pendingEvaluatorClarify).toBeNull()
  })

  const live = (messageId: string, source?: string, attempt?: number) => handleMessage({
    type: 'user_input', sessionId: 's1', clientId: 'peer', text: 'fix it',
    messageId, source, attempt, timestamp: 10,
  }, ctx() as any)

  it('ignores the held echo even if it arrives after the question', () => {
    live('u1', undefined, 2)
    expect(store.getState().sessionStates.s1!.messages).toHaveLength(1)
    expect(store.getState().sessionStates.s1!.pendingEvaluatorClarify).not.toBeNull()
    live('u1', undefined, 3)
    expect(store.getState().sessionStates.s1!.pendingEvaluatorClarify).toBeNull()
  })

  // CI watcher and SDK background-stop generators, plus BaseSession's random srv id.
  it.each([
    ['chroxy-ci-wake-mjtx0000-1', 'daemon'],
    ['chroxy-bg-stop-mjtx0000-2', 'daemon'],
    ['srv-0123456789abcdef0123456789abcdef', undefined],
  ])('keeps the card when %s arrives live during full replay and survives delta replay', (id, source) => {
    const session = replay([draft], true, () => {
      live(id!, source)
      expect(store.getState().sessionStates.s1!.messages.map(m => m.id)).toContain(id)
      expect(store.getState().sessionStates.s1!.pendingEvaluatorClarify).not.toBeNull()
    })
    // Replay settlement removes srv rows; real CI/background-stop rows remain.
    expect(session.messages.some(m => m.id === id)).toBe(source === 'daemon')
    expect(session.pendingEvaluatorClarify).not.toBeNull()
    const delta = replay([], false)
    expect(delta.messages.some(m => m.id === id)).toBe(source === 'daemon')
    expect(delta.pendingEvaluatorClarify).not.toBeNull()
  })

  it('never counts a retained server-assigned row as an answer', () => {
    const state = store.getState().sessionStates.s1!
    const messages: ChatMessage[] = [
      { id: 'u1', type: 'user_input', content: 'fix it', timestamp: 1, attempt: 2 },
      { id: 'srv-0123456789abcdef0123456789abcdef', type: 'user_input', content: 'internal', timestamp: 2 },
    ]
    expect(clarifyAnsweredInHistory({ ...state, messages })).toBe(false)
  })

  it.each([[false], [true]])('waits for the last of two overlapping replays (answered: %s)', (answered) => {
    const entries = [
      { messageType: 'user_input', content: 'older', messageId: 'u0' }, draft,
      ...(answered ? [{ messageType: 'user_input', content: 'src/a.ts', messageId: 'u2' }] : []),
    ]
    const frame = (type: string) => handleMessage({ type, sessionId: 's1', fullHistory: true }, ctx() as any)
    const rows = () => entries.forEach((e, i) => handleMessage({ type: 'message', sessionId: 's1', timestamp: i + 1, historySeq: i + 1, ...e }, ctx() as any))
    replay([entries[0]!, draft])
    frame('history_replay_start')
    frame('history_replay_start')
    rows()
    frame('history_replay_end')
    expect(store.getState().sessionStates.s1!.pendingEvaluatorClarify).not.toBeNull()
    rows()
    frame('history_replay_end')
    expect((store.getState() as any).sessionStates.s1.pendingEvaluatorClarify === null).toBe(answered)
  })

  it('ignores a replayed real daemon turn carrying its source', () => {
    expect(replay([draft, {
      messageType: 'user_input', messageId: 'chroxy-bg-stop-mjtx0000-2',
      content: 'Background work stopped', source: 'daemon',
    }]).pendingEvaluatorClarify).not.toBeNull()
  })

  it('keeps a peer card after the actual server emission sequence', async () => {
    const session = createMockSession()
    session.promptEvaluator = true
    const frames: Record<string, unknown>[] = []
    const serverCtx = nsCtx({
      send: () => {},
      broadcastToSession: (_sid: string, msg: Record<string, unknown>) => {
        frames.push(msg)
        handleMessage(msg, ctx() as any)
      },
      updatePrimary: () => {}, getPrimary: () => null,
      sessionManager: {
        getSession: () => ({ session, name: 'S', cwd: '/tmp' }),
        isBudgetPaused: () => false, recordUserInput: () => {},
        touchActivity: () => {}, getHistoryCount: () => 0,
      },
      evaluateDraft: async () => ({ verdict: 'clarify', clarification: 'Which file?' }),
    })
    await inputHandlers.input({}, { id: 'sender', activeSessionId: 's1' }, {
      data: 'please fix the thing in the function', clientMessageId: 'held-from-server',
    }, serverCtx)
    expect(frames.map(m => m.type)).toEqual(['user_input', 'evaluator_clarify'])
    const echo = frames[0]!
    expect(frames[1]).toMatchObject({ messageId: echo.messageId, attempt: echo.attempt })
    expect(store.getState().sessionStates.s1!.pendingEvaluatorClarify).toMatchObject({ messageId: echo.messageId, attempt: echo.attempt })
    live('human-answer')
    expect(store.getState().sessionStates.s1!.pendingEvaluatorClarify).toBeNull()
  })

})
