/**
 * Tests for message-handler state cleanup (#832, #844).
 *
 * Uses _testMessageHandler to invoke handleMessage directly
 * with a mock Zustand store.
 */
import { Alert } from 'react-native';
import {
  _testMessageHandler,
  updateSession,
  setStore,
  sendIfOpen,
  _testResetStore,
  resetAllHandlerState,
  CLIENT_PROTOCOL_VERSION,
  SUBSCRIBE_SESSIONS_CHUNK_SIZE,
  clearPermissionSplits,
  clearDeltaBuffers,
  resetReplayFlags,
  registerPendingPermissionModeRequest,
  _testClearPendingPermissionModeRequests,
  setDeltaFlushIntervalOverride,
  startHeartbeat,
  stopHeartbeat,
  HEARTBEAT_INTERVAL_MS,
  prepareEagerKeyExchange,
  setPendingKeyPair,
} from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import { beginInputDelivery, isRetrySafeNotDispatched, recoverRejectedComposer } from '@chroxy/store-core';
import {
  buildChatViewMessages,
  PERMISSION_ALREADY_ANSWERED_NOTICE,
  PERMISSION_DECISION_TOKENS,
  isLivePermissionPrompt,
  resetReplayReconcile,
  wasPromptLiveDuringReplay,
  getReplayWindowDepth,
  getLiveReplayLedgerSessionIds,
  DELTA_FLUSH_FLOOR_MS,
  DELTA_FLUSH_MAX_MS,
  selectPermissionModesForProvider,
} from '@chroxy/store-core';
import { clearPersistedSession } from '../../store/persistence';
import { setCallback, clearAllCallbacks } from '../../store/imperative-callbacks';
import { useMultiClientStore } from '../../store/multi-client';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { useNotificationStore } from '../../store/notifications';
import type { ConnectionContext, ConnectionState } from '../../store/types';

// Mock persistence to track calls
jest.mock('../../store/persistence', () => ({
  // #9938 — the cache owner's fail-safe wipe (owner not read yet at verification).
  cancelPendingPersists: jest.fn(),
  removePersistedSessionData: jest.fn(() => Promise.resolve(true)),
  persistRejectedCredential: jest.fn(() => Promise.resolve()),
  loadRejectedCredential: jest.fn(() => Promise.resolve(null)),
  removeRejectedCredentialIf: jest.fn(() => Promise.resolve(false)),
  clearPersistedSession: jest.fn(() => Promise.resolve()),
  persistSessionMessages: jest.fn(),
  persistViewMode: jest.fn(),
  persistActiveSession: jest.fn(),
  persistTerminalBuffer: jest.fn(),
  loadPersistedState: jest.fn(),
  loadSessionMessages: jest.fn(),
  clearPersistedState: jest.fn(),
  _resetForTesting: jest.fn(),
}));

// Mock Alert
jest.spyOn(Alert, 'alert').mockImplementation(() => {});

/** Create a minimal mock Zustand store */
function createMockStore(initialState: Partial<ConnectionState>) {
  let state = initialState as ConnectionState;
  return {
    getState: () => state,
    setState: (updater: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) => {
      if (typeof updater === 'function') {
        state = { ...state, ...updater(state) };
      } else {
        state = { ...state, ...updater };
      }
    },
    subscribe: () => () => {},
    destroy: () => {},
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  clearAllCallbacks();
});

// Issue #2904: bound-token errors should be rewritten into actionable prose
// that names the bound session and offers a disconnect shortcut.
describe('session_error SESSION_TOKEN_MISMATCH UX', () => {
  it('surfaces bound session name and a Disconnect action when boundSessionName is present', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_error',
      code: 'SESSION_TOKEN_MISMATCH',
      message: 'Not authorized: client is bound to a specific session',
      boundSessionId: 'sess-xyz',
      boundSessionName: 'MarchBorne',
    });

    expect(alertSpy).toHaveBeenCalled();
    const [title, body, buttons] = alertSpy.mock.calls[0];
    expect(String(body)).toContain('MarchBorne');
    expect(String(title).toLowerCase()).not.toBe('session error'); // title should be specific, not generic
    expect(Array.isArray(buttons)).toBe(true);
    expect((buttons as { text: string }[]).some((b) => /disconnect/i.test(b.text))).toBe(true);
  });

  // Regression for the Copilot/agent-review finding on PR #2911:
  // the Disconnect button's onPress must actually close the active socket
  // and forget the saved connection — otherwise the UX promise is empty.
  it('Disconnect button actually calls disconnect() and clearSavedConnection()', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const disconnect = jest.fn();
    const clearSavedConnection = jest.fn(() => Promise.resolve());
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      disconnect,
      clearSavedConnection,
    } as any);
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_error',
      code: 'SESSION_TOKEN_MISMATCH',
      boundSessionId: 'sess-xyz',
      boundSessionName: 'MarchBorne',
    });

    const [, , buttons] = alertSpy.mock.calls[0];
    const disconnectBtn = (buttons as { text: string; onPress?: () => void }[]).find(
      (b) => /disconnect/i.test(b.text),
    );
    expect(disconnectBtn).toBeDefined();
    disconnectBtn!.onPress!();
    expect(disconnect).toHaveBeenCalled();
    expect(clearSavedConnection).toHaveBeenCalled();
  });

  it('falls back to generic alert when boundSessionName is missing', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_error',
      code: 'SESSION_TOKEN_MISMATCH',
      message: 'Not authorized: client is bound to a specific session',
      // no boundSessionName — old server
    });

    expect(alertSpy).toHaveBeenCalledWith('Session Error', 'Not authorized: client is bound to a specific session');
  });
});

// #5589 / #5281 — explicit primary-ownership. The server names the primary
// (`primaryClientId`); the app derives THIS device's role (vs the canonical
// myClientId in useMultiClientStore) and stores it per-session on sessionRole.
describe('session_role handler (#5589 / #5281)', () => {
  beforeEach(() => {
    useMultiClientStore.getState().reset();
  });

  it('derives observer when another device holds primary', () => {
    useMultiClientStore.getState().setMyClientId('me');
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_role', sessionId: 's1', primaryClientId: 'other' });

    const ss = store.getState().sessionStates.s1;
    expect(ss.sessionRole).toBe('observer');
    expect(ss.primaryClientId).toBe('other');
  });

  it('derives primary when THIS device holds primary', () => {
    useMultiClientStore.getState().setMyClientId('me');
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_role', sessionId: 's1', primaryClientId: 'me' });

    const ss = store.getState().sessionStates.s1;
    expect(ss.sessionRole).toBe('primary');
    expect(ss.primaryClientId).toBe('me');
  });

  it('derives unclaimed when the slot is vacated (nobody-until-claim)', () => {
    useMultiClientStore.getState().setMyClientId('me');
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), sessionRole: 'observer', primaryClientId: 'other' } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_role', sessionId: 's1', primaryClientId: null });

    const ss = store.getState().sessionStates.s1;
    expect(ss.sessionRole).toBe('unclaimed');
    expect(ss.primaryClientId).toBeNull();
  });

  it('ignores a session_role for a session not in the local store', () => {
    useMultiClientStore.getState().setMyClientId('me');
    const store = createMockStore({ activeSessionId: null, sessionStates: {} });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_role', sessionId: 'ghost', primaryClientId: 'other' });

    expect(store.getState().sessionStates.ghost).toBeUndefined();
  });
});

// #5589 / #5281 — input_conflict (incl. a PRIMARY_HELD claim rejection) is an
// expected shared-session event, NOT a failure: it must surface a calm inline
// system notice rather than the loud generic Alert, and drop the stranded
// optimistic send.
describe('session_error input_conflict handler (#5589 / #5281)', () => {
  it('appends a calm system notice and drops the rejected optimistic send (no Alert)', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          messages: [
            { id: 'older', type: 'user_input', content: 'earlier', timestamp: 0 } as any,
            { id: 'user-123', type: 'user_input', content: 'hi', timestamp: 1 } as any,
            { id: 'thinking', type: 'thinking', content: '', timestamp: 2 } as any,
          ],
          streamingMessageId: 'pending',
        },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const reason = 'Session is already processing input from another device. Wait for it to finish or interrupt first.';
    _testMessageHandler.handle({
      type: 'session_error',
      category: 'input_conflict',
      sessionId: 's1',
      clientMessageId: 'user-123',
      message: reason,
    });

    // No loud modal — the calm path was taken.
    expect(alertSpy).not.toHaveBeenCalled();
    const ss = store.getState().sessionStates.s1;
    // Stranded optimistic send + spinner gone; prior real message untouched.
    expect(ss.messages.find((m: any) => m.id === 'user-123')).toBeUndefined();
    expect(ss.messages.find((m: any) => m.type === 'thinking')).toBeUndefined();
    expect(ss.messages.find((m: any) => m.id === 'older')).toBeDefined();
    expect(ss.streamingMessageId).toBeNull();
    // A calm system notice carrying the server's reason was appended.
    const notice = ss.messages.find((m: any) => m.type === 'system' && m.content === reason);
    expect(notice).toBeDefined();
  });

  // #9035 — the refused text must be recoverable: the conflict resolves the
  // send's delivery record so the composer recovery can put the text back.
  describe('refused input stays recoverable (#9035)', () => {
    const conflict = (sessionId: string, clientMessageId?: string) => ({
      type: 'session_error', category: 'input_conflict', sessionId, message: 'busy',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    const seed = () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any, { sessionId: 's2', name: 'S2' } as any],
        sessionStates: {
          s1: { ...createEmptySessionState(), inputDeliveries: beginInputDelivery({}, 'user-1', undefined, 1, 's1') },
          s2: { ...createEmptySessionState(), inputDeliveries: beginInputDelivery({}, 'user-2', undefined, 1, 's2') },
        },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());
      return (sid: string) => (store.getState() as any).sessionStates[sid].inputDeliveries;
    };

    it('restores into an empty composer; offers instead of overwriting newer typing', () => {
      const deliveries = seed();
      _testMessageHandler.handle(conflict('s1', 'user-1'));
      const delivery = deliveries('s1')['user-1'];
      expect(isRetrySafeNotDispatched(delivery)).toBe(true);
      const restore = jest.fn(() => true);
      expect(recoverRejectedComposer(delivery, 'refused', { originalSessionActive: true, composerUnchanged: true, restore })).toBe('restored');
      const guarded = jest.fn(() => true);
      expect(recoverRejectedComposer(delivery, 'refused', { originalSessionActive: true, composerUnchanged: false, restore: guarded })).toBe('offer');
      expect(guarded).not.toHaveBeenCalled();
    });

    it('resolves only the refused session, not the one now on screen', () => {
      const deliveries = seed();
      _testMessageHandler.handle(conflict('s2', 'user-2'));
      expect(isRetrySafeNotDispatched(deliveries('s2')['user-2'])).toBe(true);
      expect(deliveries('s1')['user-1'].status).toBe('uncertain');
      const restore = jest.fn(() => true);
      expect(recoverRejectedComposer(deliveries('s2')['user-2'], 'refused', { originalSessionActive: false, composerUnchanged: true, restore })).toBe('offer');
      expect(restore).not.toHaveBeenCalled();
    });

    it('a refusal with no matching sent text changes nothing', () => {
      const deliveries = seed();
      _testMessageHandler.handle(conflict('s1'));
      _testMessageHandler.handle(conflict('s1', 'user-unknown'));
      expect(deliveries('s1')['user-1'].status).toBe('uncertain');
      expect(deliveries('s1')['user-unknown']).toBeUndefined();
    });
  });

  it('surfaces a PRIMARY_HELD claim rejection as the same calm notice', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const reason = 'Another device is the primary for this session. Request a hand-off or wait for it to release.';
    _testMessageHandler.handle({
      type: 'session_error',
      category: 'input_conflict',
      sessionId: 's1',
      code: 'PRIMARY_HELD',
      primaryClientId: 'other',
      message: reason,
    });

    expect(alertSpy).not.toHaveBeenCalled();
    const ss = store.getState().sessionStates.s1;
    expect(ss.messages.find((m: any) => m.type === 'system' && m.content === reason)).toBeDefined();
  });
});

// #4879: quiet "user-initiated Stop" confirmation. The wire path (CliSession
// → SessionManager → ws-forwarding → ServerSessionStoppedSchema) was wired
// in #4868; this branch surfaces it to the mobile UX as a subtle status
// strip rather than an Alert.
describe('session_stopped handler (#4879)', () => {
  it('sets stoppedAt + stoppedCode on the explicit target session', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const before = Date.now();
    _testMessageHandler.handle({ type: 'session_stopped', sessionId: 's2', code: 143 });
    const after = Date.now();

    const state = store.getState();
    // s1 (active) is untouched — the message targeted s2 explicitly.
    expect(state.sessionStates.s1.stoppedAt).toBeNull();
    expect(state.sessionStates.s1.stoppedCode).toBeNull();
    // s2 carries the marker + the reported exit code.
    expect(state.sessionStates.s2.stoppedCode).toBe(143);
    const stoppedAt = state.sessionStates.s2.stoppedAt as number;
    expect(typeof stoppedAt).toBe('number');
    expect(stoppedAt).toBeGreaterThanOrEqual(before);
    expect(stoppedAt).toBeLessThanOrEqual(after);
  });

  it('falls back to the active session when sessionId is omitted (legacy-cli)', () => {
    // Legacy-cli broadcasts omit sessionId (ServerSessionStoppedSchema makes
    // it optional). The handler must still surface the marker on the user's
    // current session so the inline banner lights up.
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_stopped', code: 0 });

    const state = store.getState();
    expect(state.sessionStates.s1.stoppedCode).toBe(0);
    expect(state.sessionStates.s1.stoppedAt).not.toBeNull();
  });

  it('handles missing code (future in-process providers per #4756 follow-up)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_stopped' });

    const state = store.getState();
    expect(state.sessionStates.s1.stoppedAt).not.toBeNull();
    expect(state.sessionStates.s1.stoppedCode).toBeNull();
  });

  it('does NOT show an Alert (confirmation is intentionally inline, not modal)', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_stopped', sessionId: 's1', code: 0 });

    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('ignores messages targeting an unknown sessionId (defensive — server may race a destroy)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_stopped', sessionId: 'unknown-session', code: 0 });

    const state = store.getState();
    expect(state.sessionStates.s1.stoppedAt).toBeNull();
    expect(state.sessionStates).not.toHaveProperty('unknown-session');
  });

  it('claude_ready clears the stopped marker so the inline strip auto-dismisses', () => {
    // The cleanup path: operator taps Stop, sees the strip, sends another
    // message, server restarts the child, claude_ready arrives, the strip
    // disappears. Verifies the handleClaudeReady patch shape — both
    // fields must collapse to null on the same patch object the case
    // branch applies, otherwise the strip would linger forever.
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), stoppedAt: 123, stoppedCode: 0 } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'claude_ready' });

    const state = store.getState();
    expect(state.sessionStates.s1.stoppedAt).toBeNull();
    expect(state.sessionStates.s1.stoppedCode).toBeNull();
    expect(state.sessionStates.s1.claudeReady).toBe(true);
  });
});

// #4909: the `session_stopped` event is transient and NOT recorded into
// per-session history (#4868 wire path), so it isn't replayed on reconnect.
// However, the client-side `stoppedAt`/`stoppedCode` derived state survives
// the WebSocket teardown in Zustand store memory — the strip flashes back
// into view until activity resumes. `history_replay_start` is the canonical
// "reconnect handshake" event and clears the stale marker for the same
// reason it clears `activeAgents`/`isPlanPending`.
describe('history_replay_start clears stale session_stopped marker (#4909)', () => {
  afterEach(() => {
    resetReplayFlags();
  });

  it('clears stoppedAt + stoppedCode on history_replay_start for the target session', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), stoppedAt: 1700000000000, stoppedCode: 143 },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });

    const state = store.getState();
    expect(state.sessionStates.s1.stoppedAt).toBeNull();
    expect(state.sessionStates.s1.stoppedCode).toBeNull();
  });

  it('clears stoppedAt for a background (non-active) session reconnecting', () => {
    // The strip can flash on an inactive session too — `history_replay_start`
    // targets `replayTargetId` (per-session) rather than activeSessionId so
    // a background session reconnecting also sheds its stale marker.
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: { ...createEmptySessionState(), stoppedAt: 1700000000000, stoppedCode: 0 },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's2' });

    const state = store.getState();
    expect(state.sessionStates.s2.stoppedAt).toBeNull();
    expect(state.sessionStates.s2.stoppedCode).toBeNull();
    // s1 (active, not the replay target) is untouched.
    expect(state.sessionStates.s1.stoppedAt).toBeNull();
  });

  it('no-op when neither field is set (avoids unnecessary state churn)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const sessionStatesBefore = store.getState().sessionStates;
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });
    const sessionStatesAfter = store.getState().sessionStates;

    // The empty patch optimization in updateSession should leave the
    // sessionStates map reference unchanged when there's nothing to clear.
    expect(sessionStatesAfter.s1.stoppedAt).toBeNull();
    expect(sessionStatesAfter.s1.stoppedCode).toBeNull();
    expect(sessionStatesAfter).toBe(sessionStatesBefore);
  });

  it('handles unknown session id without throwing (defensive — server may race)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() =>
      _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'unknown-id' }),
    ).not.toThrow();

    expect(store.getState().sessionStates).not.toHaveProperty('unknown-id');
  });
});

// #7402 — the `isPlanPending` / `planAllowedPrompts` wipe on
// `history_replay_start` must target the session the frame is REPLAYING, not
// whichever session happens to be active. Same mis-keying #7340 fixed for
// `activeAgents` in the block immediately above it, and #4909 fixed for
// `stoppedAt`/`stoppedCode` in the block below.
//
// `subscribe_sessions` replays every newly-subscribed BACKGROUND session
// (server `session-handlers.js`), and both clients fire it for all non-active
// sessions on every `session_list` — i.e. on every reconnect. Keyed to
// `activeSessionId`, that burst cancels a pending plan approval the user is
// looking at, on the very reconnect that is supposed to restore it.
describe('history_replay_start: isPlanPending wipe targeting (#7402)', () => {
  afterEach(() => {
    resetReplayFlags();
  });

  function seedTwoSessions() {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: { ...createEmptySessionState(), isPlanPending: true, planAllowedPrompts: [{ tool: 'ExitPlanMode', prompt: 'go ahead' }] },
        s2: createEmptySessionState(),
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  it("a background session's replay does not cancel the active session's pending plan", () => {
    const store = seedTwoSessions();

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's2' });

    const state = store.getState();
    expect(state.sessionStates.s1.isPlanPending).toBe(true);
    expect(state.sessionStates.s1.planAllowedPrompts).toEqual([{ tool: 'ExitPlanMode', prompt: 'go ahead' }]);
  });

  it('still clears the active session when it is the one being replayed', () => {
    const store = seedTwoSessions();

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });

    const state = store.getState();
    expect(state.sessionStates.s1.isPlanPending).toBe(false);
    expect(state.sessionStates.s1.planAllowedPrompts).toEqual([]);
  });

  it("clears a background session's own pending plan when it is the replay target", () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: { ...createEmptySessionState(), isPlanPending: true, planAllowedPrompts: [{ tool: 'ExitPlanMode', prompt: 'yes' }] },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's2' });

    const state = store.getState();
    expect(state.sessionStates.s2.isPlanPending).toBe(false);
    expect(state.sessionStates.s2.planAllowedPrompts).toEqual([]);
  });

  // Frames without an explicit sessionId fall back to activeSessionId via
  // sharedHistoryReplayStart, so the single-session case is unchanged.
  it('falls back to the active session when the frame omits sessionId', () => {
    const store = seedTwoSessions();

    _testMessageHandler.handle({ type: 'history_replay_start' });

    const state = store.getState();
    expect(state.sessionStates.s1.isPlanPending).toBe(false);
    expect(state.sessionStates.s1.planAllowedPrompts).toEqual([]);
  });

  // The wipe now runs against the REPLAYED session, which — unlike the active
  // one — can be a partially-built state whose transient slices are undefined.
  it('does not throw when the replayed session state is partially built', () => {
    const store = seedTwoSessions();
    // `activeAgents` is the slice the `?? 0` guard in the merged updater
    // actually defends — deleting only the plan slices leaves the test unable
    // to fail for the reason it is named after (neither is read unguarded).
    delete (store.getState().sessionStates.s2 as any).activeAgents;
    delete (store.getState().sessionStates.s2 as any).isPlanPending;
    delete (store.getState().sessionStates.s2 as any).planAllowedPrompts;

    expect(() =>
      _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's2' }),
    ).not.toThrow();

    // ...and the active session's pending plan is still untouched.
    expect(store.getState().sessionStates.s1.isPlanPending).toBe(true);
  });
});

// #7410 — the `answered: '(resolved)'` sweep on `history_replay_end` must
// target the session the frame is ENDING, not whichever session happens to be
// active. Fourth instance of this mis-keying in this file after #4909
// (`stoppedAt`), #7340 (`activeAgents`) and #7402 (`isPlanPending`), and the
// worst of the four: the predicate is `type === 'prompt' && !answered`, which
// matches LIVE prompts as well as replayed ones. `isLivePermissionPrompt`
// (store-core) is `type === 'prompt' && requestId && expiresAt > now &&
// !answered`, so a stamp of '(resolved)' takes a live prompt out of the
// pending-permission surface — and AskUserQuestion emits `type: 'prompt'` too.
//
// `subscribe_sessions` replays every background session on every reconnect, so
// keyed to `activeSessionId` this silently dismissed a permission approval the
// user was looking at, every time a second session reconnected.
describe("history_replay_end: '(resolved)' sweep targeting (#7410)", () => {
  afterEach(() => {
    resetReplayFlags();
  });

  /**
   * An AskUserQuestion-shaped prompt: `type: 'prompt'` with no `requestId` and
   * no `expiresAt`. `user_question` IS in the server's history ring buffer, so
   * this is what a genuinely REPLAYED prompt looks like — and it is what the
   * sweep exists to stamp. `isLivePermissionPrompt` is false for it.
   */
  function historicalPrompt(id: string) {
    return {
      id,
      type: 'prompt',
      content: 'Which approach?',
      options: ['a', 'b'],
      timestamp: 1,
    } as any;
  }

  /** A live, unanswered permission prompt — `isLivePermissionPrompt` is true. */
  function livePrompt(id: string, requestId: string) {
    return {
      id,
      type: 'prompt',
      content: 'Allow Write to src/index.ts?',
      requestId,
      // Computed per call, not once at describe-collection time: a slow suite
      // would otherwise leave the fixture expired and silently non-live.
      expiresAt: Date.now() + 600_000,
      timestamp: 1,
    } as any;
  }

  /**
   * A permission prompt whose frame carried no `remainingMs`. `remainingMs` is
   * `.optional()` in `ServerPermissionRequestSchema` and the shared parser maps
   * an omitted value to `null`, so the client leaves `expiresAt` undefined —
   * giving a genuinely LIVE, answerable prompt for which
   * `isLivePermissionPrompt` is FALSE. This is the shape that made an earlier
   * `!isLivePermissionPrompt(...)` predicate stamp a live approval.
   */
  function livePromptNoTtl(id: string, requestId: string) {
    return {
      id,
      type: 'prompt',
      content: 'Allow Bash: rm -rf /tmp/x?',
      requestId,
      timestamp: 1,
    } as any;
  }

  function seed(s1First: any, s2First: any) {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [s1First] },
        s2: { ...createEmptySessionState(), messages: [s2First] },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  // --- the keying guard -----------------------------------------------------
  //
  // HISTORICAL prompts on both sides on purpose. If s1 held a LIVE prompt here
  // the live-prompt exclusion would protect it too, and the test would still
  // pass with the keying reverted to `updateActiveSession` — pinning nothing.
  // Keyed correctly is the ONLY reason s1's prompt survives this case.
  it("a background session's replay-end stamps that session, not the active one", () => {
    const store = seed(historicalPrompt('p1'), historicalPrompt('p2'));

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's2' });

    const st = store.getState().sessionStates;
    expect((st.s1.messages[0] as any).answered).toBeUndefined();
    expect((st.s2.messages[0] as any).answered).toBe('(resolved)');
  });

  it('still stamps the active session when it is the one being replayed', () => {
    const store = seed(historicalPrompt('p1'), historicalPrompt('p2'));

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const st = store.getState().sessionStates;
    expect((st.s1.messages[0] as any).answered).toBe('(resolved)');
    expect((st.s2.messages[0] as any).answered).toBeUndefined();
  });

  it('falls back to the active session when the frame omits sessionId', () => {
    const store = seed(historicalPrompt('p1'), historicalPrompt('p2'));

    _testMessageHandler.handle({ type: 'history_replay_end' } as any);

    expect((store.getState().sessionStates.s1.messages[0] as any).answered).toBe('(resolved)');
  });

  // --- the live-prompt exclusion --------------------------------------------
  //
  // `permission_request` is in the server's `builtinTransient` list, so it is
  // never in the history ring buffer: a live permission prompt present at
  // replay-end always raced the (chunked, back-pressure-paused) replay rather
  // than being replayed. Stamping it destroys the approval the user
  // reconnected to answer.
  it("does not stamp a LIVE permission prompt belonging to the REPLAYED session", () => {
    const store = seed(historicalPrompt('p1'), livePrompt('p2', 'req-2'));
    // Positive control: prove the fixture is live BEFORE asserting it survives,
    // so a malformed fixture fails rather than satisfying the assertion for
    // free (#7409's lesson).
    expect(
      isLivePermissionPrompt(store.getState().sessionStates.s2.messages[0] as any, Date.now()),
    ).toBe(true);

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's2' });

    const s2Prompt = store.getState().sessionStates.s2.messages[0] as any;
    expect(s2Prompt.answered).toBeUndefined();
    expect(isLivePermissionPrompt(s2Prompt, Date.now())).toBe(true);
  });

  // --- the end-to-end scenario from #7410 -----------------------------------
  //
  // Protected twice over now (wrong session AND live), which is the point: this
  // pins the user-visible regression, while the two guards above pin each
  // mechanism independently.
  it("a background session's replay-end does not resolve the active session's LIVE prompt", () => {
    const store = seed(livePrompt('p1', 'req-1'), historicalPrompt('p2'));
    expect(
      isLivePermissionPrompt(store.getState().sessionStates.s1.messages[0] as any, Date.now()),
    ).toBe(true);

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's2' });

    const s1Prompt = store.getState().sessionStates.s1.messages[0] as any;
    expect(s1Prompt.answered).toBeUndefined();
    expect(isLivePermissionPrompt(s1Prompt, Date.now())).toBe(true);
  });

  // The sweep keys off `requestId`, not liveness, and this is why. A permission
  // frame may omit `remainingMs` (`.optional()` in the schema), which leaves
  // `expiresAt` undefined and makes `isLivePermissionPrompt` false for a prompt
  // the user can still answer. A liveness-based predicate stamps it; a
  // `requestId`-based one cannot.
  it('does not stamp a live permission prompt that has no expiresAt', () => {
    const store = seed(historicalPrompt('p1'), livePromptNoTtl('p2', 'req-2'));
    const before = store.getState().sessionStates.s2.messages[0] as any;
    // Positive controls: it IS a permission prompt (has a requestId) and it is
    // NOT recognised as live — i.e. exactly the gap being closed.
    expect(before.requestId).toBe('req-2');
    expect(before.expiresAt).toBeUndefined();
    expect(isLivePermissionPrompt(before, Date.now())).toBe(false);

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's2' });

    expect((store.getState().sessionStates.s2.messages[0] as any).answered).toBeUndefined();
  });

  // `updateSession` no-ops on an id with no state. Stamping the active session
  // instead — what the pre-fix code did — was never right for a frame naming a
  // session this client does not track.
  it('stamps nothing when the replayed session has no state', () => {
    const store = seed(historicalPrompt('p1'), historicalPrompt('p2'));

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's-gone' });

    const st = store.getState().sessionStates;
    expect((st.s1.messages[0] as any).answered).toBeUndefined();
    expect((st.s2.messages[0] as any).answered).toBeUndefined();
  });
});

// #7420 — the other half of #7410. `permission_request` is server-transient, so
// a permission prompt present at replay-end always RACED the replay and
// `!m.requestId` excludes it exactly. `user_question` is NOT transient: it is in
// the history ring buffer and is re-sent on every replay, and the ChatMessage it
// builds carries no `requestId` and no `expiresAt`. So a LIVE AskUserQuestion
// that lands mid-replay is byte-identical in store state to a replayed one, and
// the pre-fix sweep stamped both — losing the answer path for that turn.
//
// The discriminator is the wire frame, recorded at arrival: `replayHistory`
// stamps every replayed history entry with `historySeq` (ws-history.js) and a
// live broadcast never carries it. store-core's replay-reconcile module notes
// the ids of questions that arrived WITHOUT one while the session's replay
// window was open, and the sweep skips exactly those.
describe("history_replay_end: '(resolved)' sweep vs a racing live AskUserQuestion (#7420)", () => {
  beforeEach(() => {
    // The live-arrival set is module state in store-core; a window left open by
    // an earlier test would otherwise decide these cases.
    resetReplayReconcile({ clearCursors: true });
  });

  afterEach(() => {
    resetReplayFlags();
    resetReplayReconcile({ clearCursors: true });
  });

  function seedOne(messages: any[] = []) {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages } },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  /**
   * A `user_question` wire frame. `historySeq` present ⇒ the replay delivered
   * it; absent ⇒ a live broadcast. That is the ONLY difference between the two
   * on the wire, which is the whole difficulty of this bug.
   */
  const question = (extra: Record<string, unknown> = {}) => ({
    type: 'user_question',
    sessionId: 's1',
    toolUseId: 'q-use-1',
    questions: [{ question: 'Which approach?', options: [{ label: 'A' }, { label: 'B' }] }],
    ...extra,
  });

  const answeredOf = (store: any, i = 0) =>
    (store.getState().sessionStates.s1.messages[i] as any).answered;

  // --- AC (a): the live racer survives -------------------------------------

  it('does not stamp a live question that arrived mid-replay (delta replay)', () => {
    const store = seedOne();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question());
    // Positive control: the prompt really was appended, so an assertion of
    // `answered === undefined` below is about the sweep and not about an
    // absent fixture.
    expect(store.getState().sessionStates.s1.messages).toHaveLength(1);
    expect(store.getState().sessionStates.s1.messages[0].type).toBe('prompt');

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    expect(answeredOf(store)).toBeUndefined();
  });

  it('does not stamp a live question that arrived mid-replay (full rebuild)', () => {
    // A pre-replay message makes the baseline non-zero, so the atomic swap at
    // replay-end is real (it slices the prefix off) rather than a no-op.
    const store = seedOne([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // Replayed first, then the live racer — the interleaving the server's
    // chunked replay actually produces.
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    _testMessageHandler.handle(question({ toolUseId: 'q-use-2' }));
    expect(store.getState().sessionStates.s1.messages).toHaveLength(3);

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    // Swap dropped the pre-replay prefix; both prompts survive it.
    expect(msgs).toHaveLength(2);
    expect(answeredOf(store, 0)).toBe('(resolved)');
    expect(answeredOf(store, 1)).toBeUndefined();
  });

  // --- AC (b): a genuinely replayed question is still stamped ---------------

  it('still stamps a question the replay itself delivered', () => {
    const store = seedOne();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question({ historySeq: 7, timestamp: 1000 }));
    expect(store.getState().sessionStates.s1.messages).toHaveLength(1);

    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    expect(answeredOf(store)).toBe('(resolved)');
  });

  it('still stamps a question that pre-dates the replay window', () => {
    const store = seedOne();
    // Live, but BEFORE any replay opened — nothing about this reconnect
    // vouches for it, so the long-standing sweep behaviour stands.
    _testMessageHandler.handle(question());
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    expect(answeredOf(store)).toBe('(resolved)');
  });

  it('forgets the previous window: a racer protected once is stamped on the NEXT replay', () => {
    const store = seedOne();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question());
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    expect(answeredOf(store)).toBeUndefined();

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    expect(answeredOf(store)).toBe('(resolved)');
  });

  it("a racer in session s1 is not protected by session s2's replay window", () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Only s2 is replaying; a live question for s1 is not inside any window of
    // its own, so s1's own replay-end still stamps it.
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's2', fullHistory: false });
    _testMessageHandler.handle(question());
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's2' });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    expect((store.getState().sessionStates.s1.messages[0] as any).answered).toBe('(resolved)');
  });

  // #7455 — the server can have two replays of ONE session in flight at once:
  // `subscribe_sessions` replays every newly-subscribed background session and
  // `switch_session` calls `replayHistory(..., { forceFull: true })`
  // unconditionally, so the wire order is start start end end. Before the
  // window became a refcount the FIRST end closed it while replay #2 was still
  // streaming, and every live question in that tail was stamped '(resolved)'.
  it('protects a racer that arrives between the two ends of overlapping replays (#7455)', () => {
    const store = seedOne();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // A racer inside the OVERLAP...
    _testMessageHandler.handle(question({ toolUseId: 'q-use-1' }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    // ...and one in the TAIL, after end#1, while replay #2 is still streaming.
    // The tail racer is the one the pre-#7455 Set lost.
    _testMessageHandler.handle(question({ toolUseId: 'q-use-2' }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    // A racer arriving BEFORE the second start was a separate defect in the
    // same file — `_rebuildBaseline` had the same non-refcount shape, so end#1's
    // atomic swap sliced that racer out of `messages` entirely. Fixed as #7477
    // and covered by the next test.
    //
    // Positive control: both questions really are in the store, so the
    // `undefined` assertions below are about the sweep and not a missing fixture.
    expect(store.getState().sessionStates.s1.messages).toHaveLength(2);
    expect(answeredOf(store, 0)).toBeUndefined();
    expect(answeredOf(store, 1)).toBeUndefined();
    // Balanced pairs ⇒ the window is closed again.
    expect(getReplayWindowDepth('s1')).toBe(0);
  });

  // #7477 — one map over from the test above, and the same non-refcount shape:
  // `_rebuildBaseline` was OVERWRITTEN by the second full start and DELETED by
  // the first end, so end#1's atomic swap sliced the array at replay #2's
  // baseline and removed the racer that arrived BEFORE start#2 from `messages`
  // entirely. A drop, not a stamp. The baseline is now owned by the OUTERMOST
  // rebuild and the swap deferred to the end that closes the last window, so
  // one swap covers both replays' appended tails.
  it('keeps a racer that arrives BETWEEN two overlapping full starts (#7477)', () => {
    // A pre-replay message makes the outer baseline non-zero, so the final swap
    // is real (it drops the prefix) rather than an identity slice.
    const store = seedOne([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // Racer #1 — after start#1 and BEFORE start#2. This is the one #7477 lost.
    _testMessageHandler.handle(question({ toolUseId: 'q-use-1' }));
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // Racer #2 — inside the overlap.
    _testMessageHandler.handle(question({ toolUseId: 'q-use-2' }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    // Racer #3 — in the tail, after end#1, while replay #2 is still streaming.
    _testMessageHandler.handle(question({ toolUseId: 'q-use-3' }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    // All three survive the single deferred swap...
    expect(msgs).toHaveLength(3);
    // ...the swap really did happen (the pre-replay prefix is gone), so this is
    // not passing because the swap was skipped altogether...
    expect(msgs.every((m: any) => m.type === 'prompt')).toBe(true);
    // ...and neither end's sweep stamped any of them.
    expect(answeredOf(store, 0)).toBeUndefined();
    expect(answeredOf(store, 1)).toBeUndefined();
    expect(answeredOf(store, 2)).toBeUndefined();
    expect(getReplayWindowDepth('s1')).toBe(0);
  });

  // #7477 review blocker — the deferral window must keep replay dedup ON.
  // Both clients gated `receivingHistoryReplay` (store-core handlers/stream.ts)
  // on a Set that the FIRST `history_replay_end` deletes, so from end#1 onward
  // everything replay #2 still had to deliver was appended with dedup switched
  // off — and replay #2 is a forceFull from offset 0, so ALL of it is a
  // re-delivery of what replay #1 already appended. Before #7477 that was
  // invisible: end#1 swapped at replay #2's baseline and discarded replay #1's
  // tail, so duplicate-then-discard netted to one copy. With the swap deferred
  // to end#2 and sliced at the OUTER baseline, both copies survive — a
  // duplicated bubble and a duplicate React key. The gate is the refcount now,
  // so the window stays open until the last end and the dedup cache is
  // actually consulted.
  it('does not duplicate an entry replay #2 re-delivers after end#1 (#7477)', () => {
    const store = seedOne();
    const replayed = () => ({
      type: 'message',
      messageType: 'response',
      content: 'the server said this exactly once',
      messageId: 'srv-m1',
      sessionId: 's1',
      timestamp: 500,
      historySeq: 4,
    });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(replayed()); // replay #1 delivers it
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' }); // replay #1 finishes first
    _testMessageHandler.handle(replayed()); // replay #2 RE-delivers the same entry
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs.map((m: any) => m.id)).toEqual(['srv-m1']);
  });

  // Positive control A — the gate is still ON inside an ordinary single replay
  // window, so the test above cannot pass by dedup being unconditional.
  it('still dedups a re-delivered entry inside ONE replay window', () => {
    const store = seedOne();
    const replayed = () => ({
      type: 'message',
      messageType: 'response',
      content: 'once',
      messageId: 'srv-m2',
      sessionId: 's1',
      timestamp: 500,
      historySeq: 4,
    });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(replayed());
    _testMessageHandler.handle(replayed());
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    expect(store.getState().sessionStates.s1.messages.map((m: any) => m.id)).toEqual(['srv-m2']);
  });

  // Positive control B — the gate is OFF once the LAST window closes, so the
  // arming lifecycle still ends. A live frame carrying an id the replay already
  // delivered is NOT suppressed (the pre-existing behaviour the dedup gate
  // exists to scope); if it were, the gate would be stuck on.
  it('stops deduping once the last replay window closes', () => {
    const store = seedOne();
    const frame = (extra: Record<string, unknown> = {}) => ({
      type: 'message',
      messageType: 'response',
      content: 'once',
      messageId: 'srv-m3',
      sessionId: 's1',
      timestamp: 500,
      ...extra,
    });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(frame({ historySeq: 4 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    expect(store.getState().sessionStates.s1.messages).toHaveLength(1);
    _testMessageHandler.handle(frame()); // live, outside any window
    expect(store.getState().sessionStates.s1.messages).toHaveLength(2);
  });

  // The SECOND arm of the same gate (#2901 tool dedup, `tool_start`). Written
  // in the re-review of #7494: reverting only the tool_start gate to Set
  // membership left BOTH full suites entirely green, so the arm was
  // load-bearing and unproven — the guard-wired-but-never-failed shape in
  // docs/false-safety-guards.md. Probed directly, it duplicates a tool chip in
  // the same window: `['tool-1','tool-1']` with the arm reverted, and one
  // commit below this branch is #7479, "heal zombie tool chips".
  it('does not duplicate a tool_start replay #2 re-delivers after end#1 (#7477)', () => {
    const store = seedOne();
    const ts = () => ({ type: 'tool_start', messageId: 'tool-1', tool: 'Bash', input: 'ls', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(ts());                                            // replay #1 delivers it
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });  // replay #1 finishes first
    _testMessageHandler.handle(ts());                                            // replay #2 RE-delivers it
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    expect(store.getState().sessionStates.s1.messages.map((m: any) => m.id)).toEqual(['tool-1']);
  });

  // #7492 — one interleave over from #7477. The OUTERMOST replay here is a
  // DELTA (the connect handshake replays the active session with a cursor,
  // ws-history.js) and a FULL rebuild starts nested inside it
  // (`switch_session` / `request_full_history` force full). The delta
  // contributes no baseline, so pre-fix the nested full start was the first to
  // set one and captured a `messages.length` that already counted the racer —
  // which the deferred swap then sliced straight out of `messages`. A drop, not
  // a stamp, exactly like #7477, reached from the other side.
  it('keeps every racer when a full rebuild nests inside a DELTA window (#7492)', () => {
    // A pre-replay message makes the outer baseline non-zero, so the final swap
    // is real (it drops the prefix) rather than an identity slice.
    const store = seedOne([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    // Racer #1 — inside the DELTA window and BEFORE the nested full start. This
    // is the one #7492 lost.
    _testMessageHandler.handle(question({ toolUseId: 'q-use-1' }));
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // Racer #2 — inside the nested full rebuild.
    _testMessageHandler.handle(question({ toolUseId: 'q-use-2' }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    // Racer #3 — after end#1, while the outer window is still open.
    _testMessageHandler.handle(question({ toolUseId: 'q-use-3' }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    // All three survive the single deferred swap...
    expect(msgs).toHaveLength(3);
    // ...the swap really did happen (the pre-replay prefix is gone), so this is
    // not passing because the rebuild was cancelled altogether...
    expect(msgs.every((m: any) => m.type === 'prompt')).toBe(true);
    // ...and neither end's sweep stamped any of them.
    expect(answeredOf(store, 0)).toBeUndefined();
    expect(answeredOf(store, 1)).toBeUndefined();
    expect(answeredOf(store, 2)).toBeUndefined();
    expect(getReplayWindowDepth('s1')).toBe(0);
  });

  // #7519 — the ORDERING artifact the #7492 interleave left behind, at the wire
  // level. When the outermost DELTA has already APPENDED before the nested full
  // start, its entries sit inside the preserved tail; `replayDedupCache` is
  // scoped at the same baseline, so the full replay's re-delivery of them is
  // suppressed and they keep their early position while the OLDER history the
  // full replay delivers lands after them. Nothing lost, transcript mis-ordered.
  // Measured on the branch point through exactly these frames:
  // ['h-2','racer','h-1'] where ['h-1','h-2','racer'] is the truth.
  //
  // The fix is per-append provenance: `handleMessage` scopes each dispatched
  // frame (its `historySeq` is the replayed-vs-live discriminator) and
  // `updateSession` reports every session-messages write, so the swap returns
  // (replayed, in the server's history order) ++ (live, in arrival order).
  it('swaps in HISTORY order when the delta appended before the nested full start (#7519)', () => {
    const store = seedOne([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    const entry = (messageId: string, extra: Record<string, unknown> = {}) => ({
      type: 'message',
      messageType: 'response',
      content: messageId,
      messageId,
      sessionId: 's1',
      timestamp: 100,
      ...extra,
    });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(entry('h-2', { historySeq: 2 })); // the delta replays the newest entry
    _testMessageHandler.handle(entry('racer')); // a LIVE broadcast — no historySeq
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(entry('h-1', { historySeq: 1 })); // full replay, oldest first
    _testMessageHandler.handle(entry('h-2', { historySeq: 2 })); // ...re-delivered, deduped
    // The array really is in the mis-ordered shape before the swap resolves it —
    // otherwise this passes on a fixture that never took effect.
    expect(store.getState().sessionStates.s1.messages.map((m: any) => m.id)).toEqual([
      'old-1',
      'h-2',
      'racer',
      'h-1',
    ]);
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs.map((m: any) => m.id).slice().sort()).toEqual(['h-1', 'h-2', 'racer']);
    expect(msgs.map((m: any) => m.id)).toEqual(['h-1', 'h-2', 'racer']);
    expect(getReplayWindowDepth('s1')).toBe(0);
  });

  it('the observation point covers the SHARED dispatch table too, not just `case message` (#7519)', () => {
    // The hook is on `updateSession`, the one funnel every session-messages
    // write goes through — including store-core's dispatch table, which reaches
    // it via the store adapter. Same interleave, but the live racer arrives as a
    // `user_question` (a different handler in a different package) and is still
    // classified live and still ordered last.
    const store = seedOne([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    const entry = (messageId: string, extra: Record<string, unknown> = {}) => ({
      type: 'message',
      messageType: 'response',
      content: messageId,
      messageId,
      sessionId: 's1',
      timestamp: 100,
      ...extra,
    });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(entry('h-2', { historySeq: 2 }));
    _testMessageHandler.handle(question({ toolUseId: 'q-live' })); // LIVE, via the dispatch table
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(entry('h-1', { historySeq: 1 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs.map((m: any) => m.type)).toEqual(['response', 'response', 'prompt']);
    expect(msgs.map((m: any) => m.content)).toEqual(['h-1', 'h-2', 'Which approach?']);
    // ...and the racer is still a racer: the sweep left it alone (#7420).
    expect(answeredOf(store, 2)).toBeUndefined();
  });

  // #7577 — a user typing mid-replay puts an optimistic bubble and the
  // `thinking` placeholder into the observed append run. The next replayed
  // message must remove that placeholder BEFORE its own append is observed.
  //
  // `sendMessage` appends the user's bubble AND a `{ id: 'thinking' }`
  // placeholder in one update. Splitting the handler's removal and append
  // gives the observer two ordinary shapes it already understands, preserving
  // the positional record without teaching it a filtered-append diff.
  it('keeps replay order when a user types and a thinking placeholder is stripped mid-replay (#7577)', () => {
    const store = seedOne([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    const entry = (messageId: string, extra: Record<string, unknown> = {}) => ({
      type: 'message',
      messageType: 'response',
      content: messageId,
      messageId,
      sessionId: 's1',
      timestamp: 100,
      ...extra,
    });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(entry('h-2', { historySeq: 2 }));
    _testMessageHandler.handle(entry('racer'));
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // `sendMessage`'s exact optimistic write (connection.ts:1710) — user bubble
    // AND placeholder, one `updateSession`, which is the funnel the hook is on.
    updateSession('s1', ((ss: any) => ({
      messages: [
        ...ss.messages.filter((m: any) => m.id !== 'thinking'),
        { id: 'u-1', type: 'user_input', content: 'typed mid-replay', timestamp: 200 },
        { id: 'thinking', type: 'thinking', content: '', timestamp: 200 },
      ],
    })) as any);
    // The next replayed entry strips the placeholder, then appends.
    _testMessageHandler.handle(entry('h-1', { historySeq: 1 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs.map((m: any) => m.id).slice().sort()).toEqual(['h-1', 'h-2', 'racer', 'u-1']);
    expect(msgs.map((m: any) => m.id)).toEqual(['h-1', 'h-2', 'racer', 'u-1']);
  });

  it('uses an extra message update only when a thinking placeholder exists (#7577)', () => {
    let store = seedOne([{ id: 'thinking', type: 'thinking', content: '', timestamp: 1 }]);
    const withPlaceholder = jest.spyOn(store, 'setState');
    _testMessageHandler.handle({
      type: 'message',
      messageType: 'response',
      content: 'first',
      messageId: 'first',
      sessionId: 's1',
      timestamp: 2,
    });
    // The shared message dispatch also applies one metadata state update;
    // placeholder removal adds exactly one call over the no-placeholder case.
    expect(withPlaceholder).toHaveBeenCalledTimes(3);
    expect(store.getState().sessionStates.s1.messages.map((m: any) => m.id)).toEqual(['first']);
    withPlaceholder.mockRestore();

    store = seedOne();
    const withoutPlaceholder = jest.spyOn(store, 'setState');
    _testMessageHandler.handle({
      type: 'message',
      messageType: 'response',
      content: 'second',
      messageId: 'second',
      sessionId: 's1',
      timestamp: 2,
    });
    expect(withoutPlaceholder).toHaveBeenCalledTimes(2);
    expect(store.getState().sessionStates.s1.messages.map((m: any) => m.id)).toEqual(['second']);
  });

  // #7524 — the same nested DELTA -> FULL interleave, plus the one extra user
  // action the #7522 reviewer found: Stop, landing between the two starts. The
  // baseline was an array INDEX captured when the window opened, and
  // `sendInterrupt` (connection.ts:1876) removes every queued bubble without
  // going anywhere near the replay window — so the swap cut two entries INTO the
  // replayed tail and the store kept only the last one. Measured pre-fix: 1
  // message where 3 were replayed.
  it('keeps the replayed set when Stop drops queued bubbles mid-window (#7524)', () => {
    const store = seedOne([
      { id: 'h-1', type: 'response', content: 'history', timestamp: 1 },
      { id: 'q-1', type: 'user', content: 'queued one', timestamp: 2 },
      { id: 'q-2', type: 'user', content: 'queued two', timestamp: 3 },
    ]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    // Verbatim the shape of `sendInterrupt`'s optimistic drop: the queued
    // bubbles leave `messages`, the replay window is untouched.
    store.setState((prev: any) => ({
      sessionStates: {
        ...prev.sessionStates,
        s1: {
          ...prev.sessionStates.s1,
          messages: prev.sessionStates.s1.messages.filter(
            (m: any) => m.id !== 'q-1' && m.id !== 'q-2',
          ),
        },
      },
    }));
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(question({ toolUseId: 'r-1' }));
    _testMessageHandler.handle(question({ toolUseId: 'r-2' }));
    _testMessageHandler.handle(question({ toolUseId: 'r-3' }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    const msgs = store.getState().sessionStates.s1.messages;
    // All three survive the single deferred swap (pre-fix: only the last one)...
    expect(msgs).toHaveLength(3);
    // ...and the swap really happened — the surviving pre-replay entry is gone,
    // so this is not passing because the rebuild was cancelled altogether.
    expect(msgs.every((m: any) => m.type === 'prompt')).toBe(true);
    expect(msgs.some((m: any) => m.id === 'h-1')).toBe(false);
    expect(getReplayWindowDepth('s1')).toBe(0);
  });

  // #7456 — the store drops a session's messages wholesale on prune and on
  // timeout; module state here used to survive both with nothing left to
  // correspond to.
  it('session_timeout drops the session live-arrival ledger (#7456)', () => {
    const store = seedOne();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question());
    const liveId = (store.getState().sessionStates.s1.messages[0] as any).id;
    expect(wasPromptLiveDuringReplay('s1', liveId)).toBe(true);

    _testMessageHandler.handle({
      type: 'session_timeout',
      sessionId: 's1',
      name: 'S1',
      idleMs: 600000,
    });

    expect(wasPromptLiveDuringReplay('s1', liveId)).toBe(false);
    expect(getReplayWindowDepth('s1')).toBe(0);
    expect(getLiveReplayLedgerSessionIds()).not.toContain('s1');
  });

  it('a session_list prune drops the pruned session live-arrival ledger (#7456)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: { s1: createEmptySessionState(), s2: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question());
    const liveId = (store.getState().sessionStates.s1.messages[0] as any).id;
    expect(wasPromptLiveDuringReplay('s1', liveId)).toBe(true);

    // s1 dropped out of the authoritative list.
    _testMessageHandler.handle({ type: 'session_list', sessions: [{ sessionId: 's2', name: 'S2' }] });

    expect(store.getState().sessionStates).not.toHaveProperty('s1');
    expect(wasPromptLiveDuringReplay('s1', liveId)).toBe(false);
    expect(getReplayWindowDepth('s1')).toBe(0);
    expect(getLiveReplayLedgerSessionIds()).not.toContain('s1');
  });
});

// #8336 — a question cut off by a daemon restart. Same frames as the dashboard's
// test of the same name (captured from the server's restore + replay path); the
// handling is shared store-core, so this pins that the mobile app gets both
// fixes: one card, marked interrupted rather than '(resolved)'.
describe('a question cut off by a daemon restart (#8336)', () => {
  beforeEach(() => {
    resetReplayReconcile({ clearCursors: true });
  });

  afterEach(() => {
    resetReplayFlags();
    resetReplayReconcile({ clearCursors: true });
  });

  const questions = [{ question: 'Which shape?', options: [{ label: 'Round' }] }];
  const heldCard = (extra: Record<string, unknown> = {}) => ({
    id: 'question-live',
    type: 'prompt',
    content: 'Which shape?',
    toolUseId: 'Q',
    timestamp: 11,
    options: [{ label: 'Round', value: 'Round' }],
    questions: [{ question: 'Which shape?', options: [{ label: 'Round', value: 'Round' }] }],
    ...extra,
  });

  function seed(messages: any[]) {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages } },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  const cards = (store: any) =>
    (store.getState().sessionStates.s1.messages as any[]).filter((m) => m.type === 'prompt');

  function replayAfterRestart(fullHistory: boolean) {
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory, latestSeq: 5 });
    _testMessageHandler.handle({
      type: 'user_question', toolUseId: 'Q', questions, timestamp: 11, interrupted: true, sessionId: 's1', historySeq: 5,
    });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1', latestSeq: 5 });
  }

  it('an open app: one card, marked interrupted, not "(resolved)"', () => {
    const store = seed([heldCard()]);
    replayAfterRestart(false);
    expect(cards(store)).toHaveLength(1);
    expect(cards(store)[0].answered).toBe('(interrupted)');
    expect(cards(store)[0].id).toBe('question-live');
  });

  it('a fresh app (full rebuild): one card, marked interrupted', () => {
    const store = seed([]);
    replayAfterRestart(true);
    expect(cards(store)).toHaveLength(1);
    expect(cards(store)[0].answered).toBe('(interrupted)');
  });

  it('a held real answer is never overwritten', () => {
    const store = seed([heldCard({ answered: 'Round' })]);
    replayAfterRestart(false);
    expect(cards(store)).toHaveLength(1);
    expect(cards(store)[0].answered).toBe('Round');
  });
});

// #7457 — the NON-racing half of #7420, and the half the client cannot fix
// alone. A question that is genuinely still PENDING comes back through the
// ordinary history replay (`user_question` is not `builtinTransient`, so it IS
// in the ring buffer), which means it carries `historySeq` and is correctly
// classified as replay-delivered by #7420's discriminator — and the sweep then
// stamps it '(resolved)'. Background the phone mid-question, reopen it, and the
// prompt is a dead pill with the agent still blocked on the resolver until it
// times out.
//
// The server closes it: `resendPendingQuestions` (ws-history.js) re-sends every
// question a session is still blocked on as a LIVE frame from `finishReplay`,
// AFTER the end frame, so the sweep has already run when it lands. The client's
// part is that a live re-delivery SUPERSEDES the copy it matches by `toolUseId`
// — `answered` cleared, id and position kept — instead of stacking a second
// bubble under the resolved one. That is the same merge `handlePermissionRequest`
// has always done for a re-sent `permission_request`.
describe('a still-PENDING question survives an ordinary reconnect (#7457)', () => {
  beforeEach(() => {
    resetReplayReconcile({ clearCursors: true });
  });

  afterEach(() => {
    resetReplayFlags();
    resetReplayReconcile({ clearCursors: true });
  });

  function seed(messages: any[] = []) {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages } },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  const question = (extra: Record<string, unknown> = {}) => ({
    type: 'user_question',
    sessionId: 's1',
    toolUseId: 'ask-1',
    questions: [{ question: 'Which approach?', options: [{ label: 'A' }, { label: 'B' }] }],
    ...extra,
  });

  const messagesOf = (store: any) => store.getState().sessionStates.s1.messages as any[];

  it('delta replay: the re-sent pending question is answerable again', () => {
    const store = seed();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    // Precondition — this IS the bug: the replay's own copy was stamped.
    expect(messagesOf(store)[0].answered).toBe('(resolved)');

    // The server's post-replay re-send: same toolUseId, NO historySeq.
    _testMessageHandler.handle(question());

    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].answered).toBeUndefined();
    expect(messagesOf(store)[0].toolUseId).toBe('ask-1');
  });

  it('full rebuild (session switch): the re-sent pending question is answerable again', () => {
    // A pre-replay message makes the baseline non-zero, so the atomic swap at
    // replay-end really slices rather than being an identity.
    const store = seed([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].answered).toBe('(resolved)');

    _testMessageHandler.handle(question());

    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].answered).toBeUndefined();
  });

  // The realistic reconnect for a client that stayed alive: it already holds the
  // question it saw LIVE before the socket dropped, and the full rebuild
  // re-delivers that same toolUseId out of the ring buffer. The replayed copy
  // must APPEND into the post-baseline tail — merged into the held copy instead
  // it would sit in the prefix that `messages.slice(base)` discards, and the
  // prompt would vanish from the transcript entirely (#7457's worse half). Then
  // the re-send revives the surviving copy.
  it('full rebuild over a copy the client already held: the prompt survives and is answerable', () => {
    const store = seed([
      {
        id: 'q-live',
        type: 'prompt',
        content: 'Which approach?',
        toolUseId: 'ask-1',
        timestamp: 1,
        options: [],
        questions: [{ question: 'Which approach?', options: [] }],
      },
    ]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    // The swap kept the replayed copy and dropped the pre-replay prefix.
    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].toolUseId).toBe('ask-1');
    expect(messagesOf(store)[0].answered).toBe('(resolved)');

    _testMessageHandler.handle(question());

    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].answered).toBeUndefined();
  });

  // Position matters: a re-send that APPENDED would move the prompt to the
  // bottom of the transcript, below turns that came after it. A delta replay is
  // append-only (no atomic swap), so index 1 here is a real position.
  it('the revived prompt keeps its place in the transcript', () => {
    const store = seed([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    expect(messagesOf(store)).toHaveLength(2);
    expect(messagesOf(store)[1].answered).toBe('(resolved)');

    _testMessageHandler.handle(question());

    expect(messagesOf(store)).toHaveLength(2);
    expect(messagesOf(store)[0].id).toBe('old-1');
    expect(messagesOf(store)[1].type).toBe('prompt');
    expect(messagesOf(store)[1].answered).toBeUndefined();
  });

  // AC (b), unchanged: no re-send means the server said nothing is pending, so
  // a long-answered question replayed out of history keeps its stamp. Green on
  // BOTH sides of the fix and stated as such — it exists to catch an over-broad
  // fix, one that un-stamped on any replayed question.
  it('a long-answered question with NO re-send stays stamped (resolved)', () => {
    const store = seed();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    expect(messagesOf(store)[0].answered).toBe('(resolved)');
  });

  // #7508 F2 — the live re-delivery must never merge into the PRE-BASELINE
  // PREFIX that a full rebuild is about to discard.
  //
  // Reachable without any overlapping-replay exotica: a provider re-emitting the
  // same `AskUserQuestion` payload (the pre-#4668 failure mode) produces a live
  // frame for a `toolUseId` the client already holds, and if the held copy is in
  // the prefix the merge writes into a message `messages.slice(base)` then throws
  // away. The prompt is not stamped and not duplicated — it is GONE. `main` does
  // not have that failure (there the live frame appends into the tail and is
  // protected by the live-arrival ledger), so it would be a regression of
  // #7420's guarantee, not merely an uncovered corner.
  it('a live re-delivery during a full rebuild never deletes the held prompt (#7508 F2)', () => {
    const store = seed([
      { id: 'old-1', type: 'response', content: 'before', timestamp: 1 },
      {
        id: 'q-live',
        type: 'prompt',
        content: 'Which approach?',
        toolUseId: 'ask-1',
        timestamp: 2,
        options: [],
        questions: [{ question: 'Which approach?', options: [] }],
      },
    ]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // LIVE (no historySeq) — the held copy is in the about-to-be-discarded prefix.
    _testMessageHandler.handle(question());
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    // Pre-fix this array was EMPTY.
    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].type).toBe('prompt');
    expect(messagesOf(store)[0].toolUseId).toBe('ask-1');
    expect(messagesOf(store)[0].answered).toBeUndefined();
  });

  // POSITIVE CONTROL for the bound above. A held copy INSIDE the rebuild tail is
  // still superseded — otherwise the fix could be "never supersede during a
  // rebuild", which would restore the duplicate bubble #7457 exists to remove
  // while leaving every assertion in the test above green.
  it('still supersedes a held copy that is INSIDE the rebuild tail', () => {
    const store = seed([{ id: 'old-1', type: 'response', content: 'before', timestamp: 1 }]);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    // The replay delivers it into the tail...
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    // ...and the server's re-send revives that tail copy in place.
    _testMessageHandler.handle(question());
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].answered).toBeUndefined();
  });

  // #7508 F3 — `answered` is a decision TOKEN (#6222/#6223). A re-delivery may
  // clear the sweep's `(resolved)` placeholder — that IS #7457's bug — but not a
  // real decision: a second device can answer after the server's pending read and
  // before the frame lands, and nothing on the wire un-sticks a prompt revived on
  // top of a real answer.
  it('a re-delivery does not erase a real answer from another device', () => {
    const store = seed([
      {
        id: 'q-answered',
        type: 'prompt',
        content: 'Which approach?',
        toolUseId: 'ask-1',
        timestamp: 2,
        answered: 'Option A',
        options: [],
        questions: [{ question: 'Which approach?', options: [] }],
      },
    ]);

    _testMessageHandler.handle(question());

    expect(messagesOf(store)).toHaveLength(1);
    expect(messagesOf(store)[0].answered).toBe('Option A');
  });

  // Two DIFFERENT questions stay two bubbles — the supersede is keyed on
  // toolUseId, not on "is a prompt".
  it('a re-send for one question does not collapse a second, unrelated one', () => {
    const store = seed();
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: false });
    _testMessageHandler.handle(question({ historySeq: 3, timestamp: 1000 }));
    _testMessageHandler.handle(question({ toolUseId: 'ask-2', historySeq: 4, timestamp: 1001 }));
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });

    _testMessageHandler.handle(question({ toolUseId: 'ask-2' }));

    expect(messagesOf(store)).toHaveLength(2);
    expect(messagesOf(store)[0].answered).toBe('(resolved)');
    expect(messagesOf(store)[1].answered).toBeUndefined();
  });
});

describe('session_timeout handler', () => {
  it('removes timed-out session from sessionStates and sessions list', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Session 1' } as any,
        { sessionId: 's2', name: 'Session 2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: { ...createEmptySessionState(), messages: [{ id: 'm1', type: 'response', content: 'hello', timestamp: 1 }] },
      },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_timeout', sessionId: 's1', name: 'Session 1', idleMs: 600000 });

    const state = store.getState();
    expect(state.sessionStates).not.toHaveProperty('s1');
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0].sessionId).toBe('s2');
  });

  it('switches active session to next available when active session times out', () => {
    const s2State = { ...createEmptySessionState(), messages: [{ id: 'm1', type: 'response' as const, content: 'from s2', timestamp: 1 }] };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Session 1' } as any,
        { sessionId: 's2', name: 'Session 2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: s2State,
      },
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_timeout', sessionId: 's1', name: 'Session 1', idleMs: 600000 });

    const state = store.getState();
    expect(state.activeSessionId).toBe('s2');
    // Active session messages should be from s2
    expect(state.sessionStates['s2'].messages).toEqual(s2State.messages);
  });

  it('sets activeSessionId to null when no sessions remain', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'Session 1' } as any],
      sessionStates: {
        s1: createEmptySessionState(),
      },
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_timeout', sessionId: 's1', name: 'Session 1', idleMs: 600000 });

    const state = store.getState();
    expect(state.activeSessionId).toBeNull();
    expect(Object.keys(state.sessionStates)).not.toContain('s1');
  });

  it('calls clearPersistedSession for the timed-out session', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'Test' } as any],
      sessionStates: { s1: createEmptySessionState() },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_timeout', sessionId: 's1', name: 'Test', idleMs: 300000 });

    expect(clearPersistedSession).toHaveBeenCalledWith('s1');
  });

  it('shows Alert with session name', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'My Project' } as any],
      sessionStates: { s1: createEmptySessionState() },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_timeout', sessionId: 's1', name: 'My Project', idleMs: 600000 });

    expect(Alert.alert).toHaveBeenCalledWith(
      'Session Closed',
      'Session "My Project" was closed due to inactivity.'
    );
  });

  it('does not affect other sessions when non-active session times out', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Active' } as any,
        { sessionId: 's2', name: 'Background' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'session_timeout', sessionId: 's2', name: 'Background', idleMs: 600000 });

    const state = store.getState();
    // Active session should remain unchanged
    expect(state.activeSessionId).toBe('s1');
    expect(state.sessionStates).toHaveProperty('s1');
    expect(state.sessionStates).not.toHaveProperty('s2');
    expect(state.sessions).toHaveLength(1);
  });
});

describe('session_list GC handler', () => {
  it('calls clearPersistedSession for sessions removed from list', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Session 1' } as any,
        { sessionId: 's2', name: 'Session 2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Send session_list that only includes s1 (s2 removed)
    _testMessageHandler.handle({
      type: 'session_list',
      sessions: [{ sessionId: 's1', name: 'Session 1' }],
    });

    expect(clearPersistedSession).toHaveBeenCalledWith('s2');
    expect(store.getState().sessionStates).not.toHaveProperty('s2');
  });

  it('does not call clearPersistedSession when no sessions removed', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'Session 1' } as any],
      sessionStates: { s1: createEmptySessionState() },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_list',
      sessions: [{ sessionId: 's1', name: 'Session 1' }],
    });

    expect(clearPersistedSession).not.toHaveBeenCalled();
  });

  it('cleans up multiple removed sessions at once', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
        { sessionId: 's3', name: 'S3' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
        s3: createEmptySessionState(),
      },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Only s1 remains
    _testMessageHandler.handle({
      type: 'session_list',
      sessions: [{ sessionId: 's1', name: 'S1' }],
    });

    expect(clearPersistedSession).toHaveBeenCalledWith('s2');
    expect(clearPersistedSession).toHaveBeenCalledWith('s3');
    expect(clearPersistedSession).toHaveBeenCalledTimes(2);
    const state = store.getState();
    expect(state.sessionStates).not.toHaveProperty('s2');
    expect(state.sessionStates).not.toHaveProperty('s3');
    expect(state.sessionStates).toHaveProperty('s1');
  });

  it('switches active session when active session is removed from list', () => {
    const s2State = { ...createEmptySessionState(), messages: [{ id: 'm1', type: 'response' as const, content: 'from s2', timestamp: 1 }] };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: s2State,
      },

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Remove active session s1, only s2 remains
    _testMessageHandler.handle({
      type: 'session_list',
      sessions: [{ sessionId: 's2', name: 'S2' }],
    });

    const state = store.getState();
    expect(state.activeSessionId).toBe('s2');
    expect(state.sessionStates['s2'].messages).toEqual(s2State.messages);
  });

  it('sets activeSessionId to null when all sessions removed via empty list', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_list',
      sessions: [],
    });

    expect(clearPersistedSession).toHaveBeenCalledWith('s1');
    expect(clearPersistedSession).toHaveBeenCalledWith('s2');
    expect(clearPersistedSession).toHaveBeenCalledTimes(2);

    const state = store.getState();
    expect(state.activeSessionId).toBeNull();
    expect(Object.keys(state.sessionStates)).toHaveLength(0);
  });
});

describe('checkpoint_restored handler', () => {
  it('calls switchSession with serverNotify:false and haptic:false', () => {
    const switchSession = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      switchSession,
    } as any);

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'checkpoint_restored', newSessionId: 's2' });

    expect(switchSession).toHaveBeenCalledWith('s2', { serverNotify: false, haptic: false, allowStarting: true });
  });

  it('does not call switchSession when newSessionId is missing', () => {
    const switchSession = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      switchSession,
    } as any);

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'checkpoint_restored' });

    expect(switchSession).not.toHaveBeenCalled();
  });

  it('does not call switchSession when newSessionId is empty string', () => {
    const switchSession = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      switchSession,
    } as any);

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'checkpoint_restored', newSessionId: '' });

    expect(switchSession).not.toHaveBeenCalled();
  });

  it('does not call switchSession when newSessionId is whitespace-only', () => {
    const switchSession = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      switchSession,
    } as any);

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'checkpoint_restored', newSessionId: '   ' });

    expect(switchSession).not.toHaveBeenCalled();
  });

  it('does not call switchSession when newSessionId is non-string', () => {
    const switchSession = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      switchSession,
    } as any);

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'checkpoint_restored', newSessionId: 42 });

    expect(switchSession).not.toHaveBeenCalled();
  });

  // #6767/#6827 — a 'files'-mode restore keeps the current session, so instead
  // of re-homing the client renders a visible system confirmation in the active
  // session's transcript (a silent files-only rewind looked like nothing happened).
  it("appends a files-restored system message (and does not switch) for a 'files'-mode restore", () => {
    const switchSession = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      switchSession,
    } as any);

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'checkpoint_restored',
      checkpointId: 'cp-1',
      mode: 'files',
      filesOnly: true,
      name: 'Before refactor',
    });

    expect(switchSession).not.toHaveBeenCalled();
    const messages = store.getState().sessionStates.s1.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'system',
      content: 'Files restored to checkpoint "Before refactor"',
    });
  });
});

describe('session_updated handler (#1381)', () => {
  it('updates session name in store', () => {
    const store = createMockStore({
      sessions: [
        { sessionId: 's1', name: 'Old Name' } as any,
        { sessionId: 's2', name: 'Other' } as any,
      ],
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_updated',
      sessionId: 's1',
      name: 'New Name',
    });

    const state = store.getState();
    expect(state.sessions[0].name).toBe('New Name');
    expect(state.sessions[1].name).toBe('Other');
  });

  it('ignores unknown session ids', () => {
    const store = createMockStore({
      sessions: [{ sessionId: 's1', name: 'Original' } as any],
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_updated',
      sessionId: 'unknown',
      name: 'Nope',
    });

    expect(store.getState().sessions[0].name).toBe('Original');
  });
});

describe('conversations_list handler', () => {
  it('populates conversationHistory and clears loading flag', () => {
    const store = createMockStore({
      conversationHistory: [],
      conversationHistoryLoading: true,
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const mockConversations = [
      { conversationId: 'conv-1', projectName: 'project-a', lastModified: Date.now(), preview: 'hello', sizeBytes: 1024 },
      { conversationId: 'conv-2', projectName: 'project-b', lastModified: Date.now(), preview: 'world', sizeBytes: 2048 },
    ];

    _testMessageHandler.handle({
      type: 'conversations_list',
      conversations: mockConversations,
    });

    const state = store.getState();
    expect(state.conversationHistory).toEqual(mockConversations);
    expect(state.conversationHistoryLoading).toBe(false);
  });

  it('falls back to empty array when conversations is not an array', () => {
    const store = createMockStore({
      conversationHistory: [{ conversationId: 'old' } as any],
      conversationHistoryLoading: true,
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'conversations_list',
      conversations: 'invalid',
    });

    const state = store.getState();
    expect(state.conversationHistory).toEqual([]);
    expect(state.conversationHistoryLoading).toBe(false);
  });
});

describe('unknown message type (default case)', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    // Reset lifecycle store so serverProtocolVersion doesn't leak across tests
    useConnectionLifecycleStore.getState().reset();
  });

  it('logs warning when server protocol version is newer than client', () => {
    useConnectionLifecycleStore.getState().setServerInfo({ serverProtocolVersion: CLIENT_PROTOCOL_VERSION + 1 });
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'some_future_feature' });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Unknown message type "some_future_feature"')
    );
  });

  it('does not log when server protocol version matches client', () => {
    useConnectionLifecycleStore.getState().setServerInfo({ serverProtocolVersion: CLIENT_PROTOCOL_VERSION });
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'some_future_feature' });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not log when server protocol version is null', () => {
    useConnectionLifecycleStore.getState().setServerInfo({ serverProtocolVersion: null });
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'some_future_feature' });

    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('client_focus_changed follow mode', () => {
  afterEach(() => {
    useMultiClientStore.getState().reset();
  });

  it('auto-switches session when followMode is true and event is from another client', () => {
    useMultiClientStore.getState().setFollowMode(true);
    useMultiClientStore.getState().setMyClientId('client-a');
    const store = createMockStore({
      followMode: true,
      myClientId: 'client-a',
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Session 1' } as any,
        { sessionId: 's2', name: 'Session 2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: { ...createEmptySessionState(), messages: [{ id: 'm1', type: 'response' as const, content: 'hello', timestamp: 1 }] },
      },

      switchSession: jest.fn(),
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'client_focus_changed',
      clientId: 'client-b',
      sessionId: 's2',
      timestamp: Date.now(),
    });

    expect(store.getState().switchSession).toHaveBeenCalledWith('s2', { allowStarting: true });
  });

  it('does NOT auto-switch when followMode is false', () => {
    const store = createMockStore({
      followMode: false,
      myClientId: 'client-a',
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Session 1' } as any,
        { sessionId: 's2', name: 'Session 2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

      switchSession: jest.fn(),
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'client_focus_changed',
      clientId: 'client-b',
      sessionId: 's2',
      timestamp: Date.now(),
    });

    expect(store.getState().switchSession).not.toHaveBeenCalled();
  });

  it('does NOT auto-switch when the focus change is from self', () => {
    useMultiClientStore.getState().setFollowMode(true);
    useMultiClientStore.getState().setMyClientId('client-a');
    const store = createMockStore({
      followMode: true,
      myClientId: 'client-a',
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Session 1' } as any,
        { sessionId: 's2', name: 'Session 2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

      switchSession: jest.fn(),
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'client_focus_changed',
      clientId: 'client-a',
      sessionId: 's2',
      timestamp: Date.now(),
    });

    expect(store.getState().switchSession).not.toHaveBeenCalled();
  });

  it('does NOT auto-switch when already on the target session', () => {
    useMultiClientStore.getState().setFollowMode(true);
    useMultiClientStore.getState().setMyClientId('client-a');
    const store = createMockStore({
      followMode: true,
      myClientId: 'client-a',
      activeSessionId: 's2',
      sessions: [
        { sessionId: 's1', name: 'Session 1' } as any,
        { sessionId: 's2', name: 'Session 2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

      switchSession: jest.fn(),
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'client_focus_changed',
      clientId: 'client-b',
      sessionId: 's2',
      timestamp: Date.now(),
    });

    expect(store.getState().switchSession).not.toHaveBeenCalled();
  });
});

describe('server_mode handler (PTY removal)', () => {
  it('sets serverMode to cli for cli mode', () => {
    const store = createMockStore({
      viewMode: 'chat',
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'server_mode', mode: 'cli' });
    // serverMode now lives in the lifecycle store (canonical source)
    expect(useConnectionLifecycleStore.getState().serverMode).toBe('cli');
  });

  it('sets serverMode to null for unknown mode values', () => {
    const store = createMockStore({
      viewMode: 'chat',
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'server_mode', mode: 'terminal' });
    // serverMode now lives in the lifecycle store (canonical source)
    expect(useConnectionLifecycleStore.getState().serverMode).toBeNull();
  });
});

describe('git result handlers', () => {
  it('dispatches git_status_result to gitStatus callback', () => {
    const cb = jest.fn();
    setCallback('gitStatus', cb);
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'git_status_result',
      branch: 'main',
      staged: [{ path: 'a.ts', status: 'modified' }],
      unstaged: [{ path: 'b.ts', status: 'added' }],
      untracked: ['c.ts'],
      error: null,
    });

    expect(cb).toHaveBeenCalledWith({
      branch: 'main',
      staged: [{ path: 'a.ts', status: 'modified' }],
      unstaged: [{ path: 'b.ts', status: 'added' }],
      untracked: ['c.ts'],
      untrackedOutsideCwd: [],
      error: null,
    });
  });

  it('passes the server-reported outside-folder flags through to the gitStatus callback (#9156)', () => {
    const cb = jest.fn();
    setCallback('gitStatus', cb);
    setStore(createMockStore({ activeSessionId: 's1', sessions: [], sessionStates: {} }) as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'git_status_result',
      branch: 'main',
      staged: [],
      unstaged: [{ path: 'link', status: 'modified', outsideCwd: true }],
      untracked: ['new-link'],
      untrackedOutsideCwd: ['new-link'],
      error: null,
    });

    expect(cb).toHaveBeenCalledWith({
      branch: 'main',
      staged: [],
      unstaged: [{ path: 'link', status: 'modified', outsideCwd: true }],
      untracked: ['new-link'],
      untrackedOutsideCwd: ['new-link'],
      error: null,
    });
  });

  it('does not crash when gitStatus callback is null', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() => {
      _testMessageHandler.handle({
        type: 'git_status_result',
        branch: 'main',
        staged: [],
        unstaged: [],
        untracked: [],
      });
    }).not.toThrow();
  });

  it('dispatches git_branches_result to gitBranches callback', () => {
    const cb = jest.fn();
    setCallback('gitBranches', cb);
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'git_branches_result',
      branches: [{ name: 'main', isCurrent: true, isRemote: false }],
      currentBranch: 'main',
    });

    expect(cb).toHaveBeenCalledWith({
      branches: [{ name: 'main', isCurrent: true, isRemote: false }],
      currentBranch: 'main',
      error: null,
    });
  });

  it('dispatches git_stage_result to gitStage callback', () => {
    const cb = jest.fn();
    setCallback('gitStage', cb);
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'git_stage_result' });

    expect(cb).toHaveBeenCalledWith({ error: null });
  });

  it('dispatches git_unstage_result to gitStage callback', () => {
    const cb = jest.fn();
    setCallback('gitStage', cb);
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'git_unstage_result' });

    expect(cb).toHaveBeenCalledWith({ error: null });
  });

  it('dispatches git_stage_result with error', () => {
    const cb = jest.fn();
    setCallback('gitStage', cb);
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'git_stage_result', error: 'failed to stage' });

    expect(cb).toHaveBeenCalledWith({ error: 'failed to stage' });
  });

  it('dispatches git_commit_result to gitCommit callback', () => {
    const cb = jest.fn();
    setCallback('gitCommit', cb);
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'git_commit_result',
      hash: 'abc123',
      message: 'feat: add feature',
    });

    expect(cb).toHaveBeenCalledWith({
      hash: 'abc123',
      message: 'feat: add feature',
      error: null,
    });
  });

  it('dispatches git_commit_result with error', () => {
    const cb = jest.fn();
    setCallback('gitCommit', cb);
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'git_commit_result',
      error: 'nothing to commit',
    });

    expect(cb).toHaveBeenCalledWith({
      hash: null,
      message: null,
      error: 'nothing to commit',
    });
  });
});

describe('permission_request rich notification details', () => {
  it.each([
    [{ command: 'a'.repeat(118) + '😀' }, 'a'.repeat(118) + '😀'],
    [{ command: 'a'.repeat(115) + '😀more' }, 'a'.repeat(115) + '😀...'],
    [{ command: 'a'.repeat(116) + '😀more' }, 'a'.repeat(116) + '...'],
    [{ command: 'a'.repeat(117) + '😀more' }, 'a'.repeat(117) + '...'],
    [{ command: 'a'.repeat(121) }, 'a'.repeat(117) + '...'],
    // JSON preview has a 120-unit prefix and no suffix. {"x":" occupies six units.
    [{ x: 'a'.repeat(113) + '😀more' }, '{"x":"' + 'a'.repeat(113)],
    [{ x: 'a'.repeat(120) }, '{"x":"' + 'a'.repeat(114)],
  ])('clips only the background notification preview (#10374, case %#)', (input, expected) => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's2', name: 'Background' } as any],
      sessionStates: { s1: createEmptySessionState(), s2: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    _testMessageHandler.handle({
      type: 'permission_request', sessionId: 's2', requestId: 'req', tool: 'Sample', input,
    });
    const state = store.getState();
    expect(state.sessionNotifications[0].inputPreview).toBe(expected);
    expect(state.sessionStates.s2.messages[0].toolInput).toEqual(input);
  });

  it('includes tool, description and inputPreview in session notification', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Active' } as any,
        { sessionId: 's2', name: 'Background' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

      sessionNotifications: [],
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's2',
      requestId: 'req-1',
      tool: 'Bash',
      description: 'Run npm test',
      input: { command: 'npm test' },
    });

    const state = store.getState();
    expect(state.sessionNotifications).toHaveLength(1);
    const notif = state.sessionNotifications[0];
    expect(notif.tool).toBe('Bash');
    expect(notif.description).toBe('Run npm test');
    expect(notif.inputPreview).toBe('npm test');
    expect(notif.requestId).toBe('req-1');
  });

  it('truncates long input previews to 120 chars', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Active' } as any,
        { sessionId: 's2', name: 'Background' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

      sessionNotifications: [],
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const longCommand = 'a'.repeat(200);
    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's2',
      requestId: 'req-2',
      tool: 'Bash',
      description: 'Run long command',
      input: { command: longCommand },
    });

    const notif = store.getState().sessionNotifications[0];
    expect(notif.inputPreview!.length).toBeLessThanOrEqual(120);
    expect(notif.inputPreview).toMatch(/\.\.\.$/);
  });

  it('omits inputPreview when no input is provided', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Active' } as any,
        { sessionId: 's2', name: 'Background' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

      sessionNotifications: [],
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's2',
      requestId: 'req-3',
      tool: 'Read',
      description: 'Read a file',
    });

    const notif = store.getState().sessionNotifications[0];
    expect(notif.tool).toBe('Read');
    expect(notif.description).toBe('Read a file');
    expect(notif.inputPreview).toBeUndefined();
  });
});

describe('plan_ready notification', () => {
  it('creates plan notification for non-active session', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Active' } as any,
        { sessionId: 's2', name: 'Background' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: createEmptySessionState(),
      },

      sessionNotifications: [],
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'plan_ready',
      sessionId: 's2',
      allowedPrompts: [{ tool: 'Bash', prompt: 'Run tests' }],
    });

    const state = store.getState();
    expect(state.sessionNotifications).toHaveLength(1);
    const notif = state.sessionNotifications[0];
    expect(notif.eventType).toBe('plan');
    expect(notif.sessionId).toBe('s2');
    expect(notif.message).toBe('Plan ready for approval');
  });

  it('does not create notification for active session plan_ready', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Active' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
      },

      sessionNotifications: [],
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'plan_ready',
      sessionId: 's1',
      allowedPrompts: [],
    });

    expect(store.getState().sessionNotifications).toHaveLength(0);
  });
});

describe('session subscription (#1692)', () => {
  it('sends subscribe_sessions after receiving session_list with multiple sessions', () => {
    const mockSend = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

      socket: { readyState: 1, send: mockSend } as any,
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_list',
      sessions: [
        { sessionId: 's1', name: 'Session 1' },
        { sessionId: 's2', name: 'Session 2' },
        { sessionId: 's3', name: 'Session 3' },
      ],
    });

    const calls = mockSend.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string));
    const subscribeCalls = calls.filter((c: Record<string, unknown>) => c.type === 'subscribe_sessions');
    expect(subscribeCalls).toHaveLength(1);
    expect(subscribeCalls[0].sessionIds).toEqual(expect.arrayContaining(['s2', 's3']));
    expect(subscribeCalls[0].sessionIds).not.toContain('s1');
  });

  it('does not send subscribe_sessions for single-session list', () => {
    const mockSend = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

      socket: { readyState: 1, send: mockSend } as any,
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_list',
      sessions: [{ sessionId: 's1', name: 'Session 1' }],
    });

    const calls = mockSend.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string));
    const subscribeCalls = calls.filter((c: Record<string, unknown>) => c.type === 'subscribe_sessions');
    expect(subscribeCalls).toHaveLength(0);
  });

  it('chunks subscribe_sessions into batches of SUBSCRIBE_SESSIONS_CHUNK_SIZE', () => {
    const mockSend = jest.fn();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

      socket: { readyState: 1, send: mockSend } as any,
    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Create enough sessions to require chunking: 1 active + (CHUNK_SIZE + 4) non-active
    const nonActiveCount = SUBSCRIBE_SESSIONS_CHUNK_SIZE + 4;
    const sessions = Array.from({ length: nonActiveCount + 1 }, (_, i) => ({
      sessionId: `s${i + 1}`,
      name: `Session ${i + 1}`,
    }));

    _testMessageHandler.handle({ type: 'session_list', sessions });

    const calls = mockSend.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string));
    const subscribeCalls = calls.filter((c: Record<string, unknown>) => c.type === 'subscribe_sessions');
    // non-active IDs should be split into 2 chunks: CHUNK_SIZE + 4
    expect(subscribeCalls).toHaveLength(2);
    expect(subscribeCalls[0].sessionIds).toHaveLength(SUBSCRIBE_SESSIONS_CHUNK_SIZE);
    expect(subscribeCalls[1].sessionIds).toHaveLength(4);
    // Active session s1 should not be in any chunk
    const allIds = subscribeCalls.flatMap((c: Record<string, unknown>) => c.sessionIds as string[]);
    expect(allIds).not.toContain('s1');
  });

  it('handles subscriptions_updated without crashing', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [],
      sessionStates: {},

    });

    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'subscriptions_updated',
      subscribedSessionIds: ['s2', 's3'],
    });
  });
});

describe('user_input cross-client echo', () => {
  it('adds user_input from another client to the session messages', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      myClientId: 'client-a',
      sessions: [{ sessionId: 's1', name: 'Session 1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [] },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'user_input',
      sessionId: 's1',
      clientId: 'client-b',
      text: 'Hello from dashboard',
      timestamp: 1000,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].type).toBe('user_input');
    expect(msgs[0].content).toBe('Hello from dashboard');
  });

  it('skips user_input from self (same clientId)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      myClientId: 'client-a',
      sessions: [{ sessionId: 's1', name: 'Session 1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [] },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'user_input',
      sessionId: 's1',
      clientId: 'client-a',
      text: 'My own message',
      timestamp: 1000,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(0);
  });
});

afterAll(() => {
  _testMessageHandler.clearContext();
});

// ---------------------------------------------------------------------------
// Issue #1728 — comprehensive tests for streaming, tool, permission, result
// ---------------------------------------------------------------------------

describe('stream_start handler', () => {
  beforeEach(() => {
    clearDeltaBuffers();
    clearPermissionSplits();
  });

  it('adds a response message and sets streamingMessageId', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1' });

    const ss = store.getState().sessionStates.s1;
    expect(ss.streamingMessageId).toBe('msg-1');
    expect(ss.messages).toHaveLength(1);
    expect(ss.messages[0]).toMatchObject({ id: 'msg-1', type: 'response', content: '' });
  });

  it('reuses existing response message on reconnect replay', () => {
    const existing = { id: 'msg-1', type: 'response' as const, content: 'partial', timestamp: 1 };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [existing], streamingMessageId: null } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1' });

    const ss = store.getState().sessionStates.s1;
    // Should set streamingMessageId without duplicating the message
    expect(ss.streamingMessageId).toBe('msg-1');
    expect(ss.messages).toHaveLength(1);
    expect(ss.messages[0].content).toBe('partial');
  });

  it('ID collision: creates suffixed response message when ID is already used by tool_use', () => {
    const toolMsg = { id: 'msg-1', type: 'tool_use' as const, content: 'Bash: ls', timestamp: 1 };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [toolMsg] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1' });

    const ss = store.getState().sessionStates.s1;
    // Suffixed ID used to avoid clobbering tool_use message
    expect(ss.streamingMessageId).toBe('msg-1-response');
    expect(ss.messages).toHaveLength(2);
    const responseMsg = ss.messages.find((m) => m.id === 'msg-1-response');
    expect(responseMsg).toBeDefined();
    expect(responseMsg?.type).toBe('response');
    // Original tool_use message untouched
    expect(ss.messages[0].id).toBe('msg-1');
    expect(ss.messages[0].type).toBe('tool_use');
  });
});

describe('reconnect replay dedup', () => {
  function setupReconnectReplay(messages: any[]) {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages, streamingMessageId: null } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    // Enter reconnect replay mode (no fullHistory = not a session switch)
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });
    return store;
  }

  afterEach(() => {
    resetReplayFlags();
  });

  it('message handler: preserves new response messages during reconnect', () => {
    const store = setupReconnectReplay([
      { id: 'msg-1', type: 'user_input', content: 'hello', timestamp: 1 },
    ]);

    _testMessageHandler.handle({
      type: 'message', messageType: 'response', content: 'world',
      messageId: 'resp-1', sessionId: 's1', timestamp: 999,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[1].type).toBe('response');
    expect(msgs[1].content).toBe('world');
  });

  it('message handler: deduplicates response by messageId during reconnect', () => {
    const store = setupReconnectReplay([
      { id: 'resp-1', type: 'response', content: 'existing response', timestamp: 1 },
    ]);

    _testMessageHandler.handle({
      type: 'message', messageType: 'response', content: 'existing response',
      messageId: 'resp-1', sessionId: 's1', timestamp: 9999,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
  });

  it('message handler: deduplicates response with suffixed ID (tool_start collision)', () => {
    const store = setupReconnectReplay([
      { id: 'msg-1', type: 'tool_use', content: 'Bash', timestamp: 1 },
      { id: 'msg-1-response', type: 'response', content: 'done', timestamp: 2 },
    ]);

    _testMessageHandler.handle({
      type: 'message', messageType: 'response', content: 'done',
      messageId: 'msg-1', sessionId: 's1', timestamp: 9999,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(2);
  });

  it('message handler: preserves response when only tool_use exists with same ID (collision without response)', () => {
    const store = setupReconnectReplay([
      { id: 'msg-1', type: 'tool_use', content: 'Bash', timestamp: 1 },
      // No 'msg-1-response' yet — app crashed before stream_end
    ]);

    _testMessageHandler.handle({
      type: 'message', messageType: 'response', content: 'output',
      messageId: 'msg-1', sessionId: 's1', timestamp: 9999,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[1].type).toBe('response');
    expect(msgs[1].content).toBe('output');
  });

  it('keeps colliding replayed tool and response identities stable across full and delta replay (#7849)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [], streamingMessageId: null },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const collisionId = 'msg-collision';
    const toolUseId = 'tool-use-1';
    const replay = (fullHistory: boolean) => {
      _testMessageHandler.handle({
        type: 'history_replay_start', sessionId: 's1', fullHistory,
      });
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: collisionId,
        toolUseId,
        tool: 'Bash',
        input: { command: 'printf ok' },
        timestamp: 10,
        historySeq: 1,
        sessionId: 's1',
      });
      _testMessageHandler.handle({
        type: 'tool_result',
        toolUseId,
        result: 'ok',
        timestamp: 20,
        historySeq: 2,
        sessionId: 's1',
      });
      _testMessageHandler.handle({
        type: 'message',
        messageType: 'response',
        messageId: collisionId,
        content: 'finished',
        timestamp: 30,
        historySeq: 3,
        sessionId: 's1',
      });
      _testMessageHandler.handle({
        type: 'history_replay_end', sessionId: 's1', latestSeq: 3,
      });
    };

    const expectStableTranscript = () => {
      const messages = store.getState().sessionStates.s1.messages;
      expect(messages.map((message: any) => ({
        id: message.id,
        type: message.type,
        content: message.content,
        toolResult: message.toolResult,
      }))).toEqual([
        { id: collisionId, type: 'tool_use', content: '{"command":"printf ok"}', toolResult: 'ok' },
        { id: `${collisionId}-response`, type: 'response', content: 'finished', toolResult: undefined },
      ]);
      expect(new Set(messages.map((message: any) => message.id)).size).toBe(2);

      const view = buildChatViewMessages(messages, null);
      expect(view.chatMessages.map((message) => message.id)).toEqual([
        collisionId,
        `${collisionId}-response`,
      ]);
      expect(view.storeMsgMap.get(collisionId)).toMatchObject({
        type: 'tool_use',
        toolResult: 'ok',
      });
      expect(view.storeMsgMap.get(`${collisionId}-response`)).toMatchObject({
        type: 'response',
        content: 'finished',
      });
    };

    replay(true);
    expectStableTranscript();
    replay(true);
    expectStableTranscript();
    replay(false);
    expectStableTranscript();
  });

  it('message handler: deduplicates non-response messages by content and timestamp', () => {
    const store = setupReconnectReplay([
      { id: 'sys-1', type: 'system', content: 'hook started', tool: null, options: null, timestamp: 1000 },
    ]);

    // Server replays non-response messages with the original timestamp
    _testMessageHandler.handle({
      type: 'message', messageType: 'system', content: 'hook started',
      sessionId: 's1', timestamp: 1000,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
  });

  it('message handler: allows non-response messages with different timestamps', () => {
    const store = setupReconnectReplay([
      { id: 'sys-1', type: 'system', content: 'hook started', tool: null, options: null, timestamp: 1000 },
    ]);

    // Different timestamp = different message occurrence, should be preserved
    _testMessageHandler.handle({
      type: 'message', messageType: 'system', content: 'hook started',
      sessionId: 's1', timestamp: 2000,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(2);
  });

  it('tool_start handler: deduplicates by stable messageId during reconnect', () => {
    const store = setupReconnectReplay([
      { id: 'tool-1', type: 'tool_use', content: 'Bash: ls', timestamp: 1 },
    ]);

    _testMessageHandler.handle({
      type: 'tool_start', messageId: 'tool-1', tool: 'Bash',
      input: 'ls', sessionId: 's1',
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
  });

  it('tool_start handler: allows new tools during reconnect', () => {
    const store = setupReconnectReplay([
      { id: 'tool-1', type: 'tool_use', content: 'Bash: ls', timestamp: 1 },
    ]);

    _testMessageHandler.handle({
      type: 'tool_start', messageId: 'tool-2', tool: 'Read',
      input: 'file.ts', sessionId: 's1',
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[1].id).toBe('tool-2');
  });

  // Regression: server replays historical user prompts as
  // { type: 'message', messageType: 'user_input' }. On plain reconnect replay
  // (not a session switch) they were silently dropped, so assistant responses
  // appeared without the prompts that triggered them.
  it('message handler: rehydrates user_input entries during reconnect replay', () => {
    const store = setupReconnectReplay([]);

    _testMessageHandler.handle({
      type: 'message', messageType: 'user_input', content: 'scan the repo',
      sessionId: 's1', timestamp: 100,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].type).toBe('user_input');
    expect(msgs[0].content).toBe('scan the repo');
  });

  // Issue #2902: sender's optimistic user_input carries the same id the
  // server stamped. On reconnect, replay must dedup by that id even when
  // content differs (server may append attachment markers) and timestamps
  // differ (client Date.now vs server Date.now).
  it('message handler: dedups replayed user_input against optimistic entry with matching id', () => {
    const sharedId = 'user-5-1700000000000';
    const store = setupReconnectReplay([
      { id: sharedId, type: 'user_input', content: 'hello', timestamp: 1 },
    ]);

    _testMessageHandler.handle({
      type: 'message',
      messageType: 'user_input',
      content: 'hello [1 file(s) attached]', // server may suffix attachment markers
      messageId: sharedId,
      sessionId: 's1',
      timestamp: 2, // differs from optimistic
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].id).toBe(sharedId);
  });

  it('message handler: preserves server messageId as ChatMessage.id on replay', () => {
    const store = setupReconnectReplay([]);

    _testMessageHandler.handle({
      type: 'message',
      messageType: 'user_input',
      content: 'preserved id',
      messageId: 'uin-9999-1',
      sessionId: 's1',
      timestamp: 42,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].id).toBe('uin-9999-1');
  });

  it('message handler: skips messageType=user_input entries outside replay', () => {
    resetReplayFlags();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'message', messageType: 'user_input', content: 'live echo',
      sessionId: 's1', timestamp: 200,
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(0);
  });
});

describe('stream_delta handler', () => {
  beforeEach(() => {
    clearDeltaBuffers();
    clearPermissionSplits();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('accumulates delta content after stream_start', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: 'Hello' });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: ' world' });
    // Flush deltas via timer
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    const msg = ss.messages.find((m) => m.id === 'msg-1');
    expect(msg?.content).toBe('Hello world');
  });

  // #5516 (epic #5514): the delta flush is scheduled on an ADAPTIVE timer
  // (was a fixed 100ms). With the constant override pinned, the first delta
  // must schedule a setTimeout at exactly that interval — proving the override
  // is honored and the call site reads it. Default (no override) is covered by
  // resolveDeltaFlushMs's own unit tests in store-core.
  it('schedules the delta flush at the overridden interval (#5516)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    try {
      setDeltaFlushIntervalOverride(16);
      _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1' });
      _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: 'Hi' });

      // The flush timer must have been scheduled at the pinned 16ms.
      const flushCall = setTimeoutSpy.mock.calls.find((c) => c[1] === 16);
      expect(flushCall).toBeDefined();

      jest.runAllTimers();
      const ss = store.getState().sessionStates.s1;
      expect(ss.messages.find((m) => m.id === 'msg-1')?.content).toBe('Hi');
    } finally {
      setDeltaFlushIntervalOverride(null);
      setTimeoutSpy.mockRestore();
    }
  });

  // #7468 — the delta flusher's adaptive window and the heartbeat's RTT
  // measurement must consume ONE RttSmoother: the one held on the handler
  // context. Both used to close over a `const` local to createDefaultContext,
  // which made `ctx.rttSmoother` a field with no reader (a permanent
  // `::warning::` from scripts/lint-write-only-ctx-fields.mjs) and made
  // "replace the context, replace the smoother" true only at construction.
  //
  // This pins the coupling behaviourally rather than by inspection. A pong
  // lands 500ms after its ping, so the heartbeat bootstraps the EWMA to
  // exactly 500ms — above DELTA_FLUSH_POOR_RTT_MS (400), which resolves the
  // flush window to DELTA_FLUSH_MAX_MS (100ms). If either consumer held a
  // smoother of its own, the flusher would still read `null` here and schedule
  // at the unknown-RTT floor (33ms) — so the batch would already have rendered
  // at the first checkpoint below. That is the exact drift the ctx-field
  // consumption prevents, and it is what makes this test go red without it.
  it('sizes the delta-flush window off the heartbeat-fed context smoother (#7468)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    const socket = { readyState: 1, send: jest.fn(), close: jest.fn() } as unknown as WebSocket;
    _testMessageHandler.setContext(createMockConnectionContext({ socket }));

    const contentOf = () =>
      store.getState().sessionStates.s1.messages.find((m) => m.id === 'msg-rtt')?.content;

    try {
      startHeartbeat(socket);
      // Ping at the heartbeat interval; pong 500ms later (well inside
      // PONG_TIMEOUT_MS, so the reaper never fires).
      jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
      jest.advanceTimersByTime(500);
      _testMessageHandler.handle({ type: 'pong' });

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-rtt', sessionId: 's1' });
      _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-rtt', sessionId: 's1', delta: 'Hi' });

      // Floor tick: with a shared smoother the window is 100ms, so nothing has
      // rendered yet. With a private one it would be 33ms and 'Hi' would be here.
      jest.advanceTimersByTime(DELTA_FLUSH_FLOOR_MS);
      expect(contentOf()).not.toBe('Hi');

      // The RTT-derived window elapses and the batch lands.
      jest.advanceTimersByTime(DELTA_FLUSH_MAX_MS - DELTA_FLUSH_FLOOR_MS);
      expect(contentOf()).toBe('Hi');
    } finally {
      stopHeartbeat();
    }
  });

  // #5515 (epic #5514): the latency instrumentation reads the optional
  // serverTs off the delta and a serverTs off the pong; neither may perturb the
  // existing hot path. Content must still accumulate and render exactly, and a
  // stamped pong must be consumed without throwing.
  it('renders delta content unchanged when serverTs is present (#5515)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1', serverTs: 1_700_000_000_000 });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: 'Hello', serverTs: 1_700_000_000_010 });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: ' world', serverTs: 1_700_000_000_020 });
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    expect(ss.messages.find((m) => m.id === 'msg-1')?.content).toBe('Hello world');
    // A stamped pong must not throw (RTT split is best-effort, dev-log only).
    expect(() => _testMessageHandler.handle({ type: 'pong', serverTs: 1_700_000_000_030 })).not.toThrow();
  });

  it('ID collision: routes deltas to suffixed response ID', () => {
    const toolMsg = { id: 'msg-1', type: 'tool_use' as const, content: 'ls', timestamp: 1 };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [toolMsg] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: 'Content' });
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    const responseMsg = ss.messages.find((m) => m.id === 'msg-1-response');
    expect(responseMsg?.content).toBe('Content');
    // tool_use message content unchanged
    const toolUseMsg = ss.messages.find((m) => m.id === 'msg-1');
    expect(toolUseMsg?.content).toBe('ls');
  });

  // #3071 — when stream_start is dropped (e.g., session not yet in store at the
  // time it arrived), the next stream_delta with the same messageId must NOT
  // concatenate onto the existing tool_use bubble. The delta handler defends
  // by detecting the type collision and lazy-creating a suffixed response.
  it('ID collision recovery: lazy-creates response when stream_start was missed', () => {
    const toolMsg = { id: 'msg-1', type: 'tool_use' as const, content: 'ls', timestamp: 1 };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [toolMsg] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Skip stream_start — simulate the dropped/raced case
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: 'After tool ' });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: 'response' });
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    const responseMsg = ss.messages.find((m) => m.id === 'msg-1-response');
    expect(responseMsg).toBeDefined();
    expect(responseMsg?.type).toBe('response');
    expect(responseMsg?.content).toBe('After tool response');
    // tool_use bubble must remain pristine — no concatenated assistant text
    const toolUseMsg = ss.messages.find((m) => m.id === 'msg-1');
    expect(toolUseMsg?.content).toBe('ls');
  });

  // Belt-and-suspenders: even if a stream_delta sneaks past the defensive
  // remap in handleStreamDelta (e.g. the colliding tool_use is added to state
  // AFTER the delta is queued in pendingDeltas), flushPendingDeltas itself
  // must never apply delta text onto a non-response message.
  it('flushPendingDeltas type-filter prevents tool_use corruption when collision slips past defensive remap', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Step 1: dispatch delta when no message exists at this id — defensive
    // remap can't catch the collision since the tool_use isn't there yet.
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-race', sessionId: 's1', delta: 'must not leak' });

    // Step 2: race condition — tool_use is added AFTER the delta is queued
    // but BEFORE the 100ms batcher flushes.
    store.setState((s: any) => ({
      sessionStates: {
        ...s.sessionStates,
        s1: {
          ...s.sessionStates.s1,
          messages: [{ id: 'msg-race', type: 'tool_use' as const, content: 'ls', timestamp: 1 }],
        },
      },
    }));

    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    const toolUse = ss.messages.find((m) => m.id === 'msg-race' && m.type === 'tool_use');
    // tool_use bubble must remain pristine — no delta concatenation
    expect(toolUse?.content).toBe('ls');
    // Orphan-create (#2611, ported in #3168) suffixes the response id when
    // there's a non-response collision, so the messages array does not contain
    // duplicate ids. Matches dashboard behaviour.
    const orphan = ss.messages.find((m) => m.id === 'msg-race-response');
    expect(orphan?.type).toBe('response');
    expect(orphan?.content).toBe('must not leak');
    // No two messages share an id.
    const ids = ss.messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // #3168: port of dashboard's #2611 orphan-create safety net. When a
  // stream_start frame is dropped (e.g. session not yet in store at the time
  // it arrived), the subsequent stream_delta has no message to attach to.
  // Pre-#3168 the app silently dropped these orphan deltas; now it lazy-creates
  // a response message at the wire id so data is preserved.
  it('lazy-creates orphan response when stream_delta arrives with no matching message (#3168)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Skip stream_start — simulate the dropped/raced case
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-orphan', sessionId: 's1', delta: 'After tool ' });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-orphan', sessionId: 's1', delta: 'response' });

    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    const orphan = ss.messages.find((m) => m.id === 'msg-orphan');
    expect(orphan?.type).toBe('response');
    expect(orphan?.content).toBe('After tool response');
  });
});

// #4922 — mirror of dashboard PR #4919 (#4889) for the mobile message handler.
// When an assistant turn streams text -> tool -> text -> tool -> text, the
// server reuses ONE messageId for the entire response. The defensive remap
// above only fires when the slot is non-response; post-tool text chunks still
// concatenate into the same response.content with no separator -- producing
// `...before filing.Filing now.Filed:` and losing paragraph breaks.
//
// Fix: when a delta arrives for a non-empty response that already has a
// tool_use appended after it, materialize a fresh continuation slot at the
// end of the messages array (suffixed id `-cont-<ts>`). The remap is written
// against the ORIGINAL incoming messageId (single-hop) so successive splits
// overwrite the entry instead of building a chain -- `_deltaIdRemaps` stays
// bounded and `handleStreamEnd`'s `_deltaIdRemaps.delete(originalId)` cleans
// up completely.
describe('post-tool text chunks split into continuation slots (#4922 / #4889)', () => {
  beforeEach(() => {
    clearDeltaBuffers();
    clearPermissionSplits();
    // The replay-guard test below opens a replay window for `s1` and never
    // receives a `history_replay_end` to close it. Without this reset,
    // any subsequent test in the block that uses session id `s1` and expects
    // the post-tool split to fire would silently skip the split (replay
    // sessions are guarded out). #4975 added such tests after the replay
    // case; reset here so test order is irrelevant.
    resetReplayFlags();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('creates a new response slot when delta arrives for a response with tool_use appended after it', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // text-A -> tool -> text-B -> tool -> text-C, all sharing messageId 'resp-1'
    _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'Let me check chroxy before filing.',
    });
    jest.runAllTimers();
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'toolu_a',
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'toolu_a',
      input: { command: 'gh issue list' },
    });
    _testMessageHandler.handle({
      type: 'tool_result',
      sessionId: 's1',
      toolUseId: 'toolu_a',
      result: 'ok',
    });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'Filing now.',
    });
    jest.runAllTimers();
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'toolu_b',
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'toolu_b',
      input: { command: 'gh issue create' },
    });
    _testMessageHandler.handle({
      type: 'tool_result',
      sessionId: 's1',
      toolUseId: 'toolu_b',
      result: 'https://...',
    });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'Filed: https://github.com/...',
    });
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    const responses = ss.messages.filter((m) => m.type === 'response');
    const tools = ss.messages.filter((m) => m.type === 'tool_use');
    expect(responses).toHaveLength(3);
    expect(tools).toHaveLength(2);
    expect(responses[0].content).toBe('Let me check chroxy before filing.');
    expect(responses[1].content).toBe('Filing now.');
    expect(responses[2].content).toBe('Filed: https://github.com/...');
    // No `.X` (period followed by capital with no space) across boundaries --
    // the join in formatTranscript inserts `\n\n` so the concatenation is safe.
    const joined = responses.map((r) => r.content).join('\n\n');
    expect(joined).not.toMatch(/\.[A-Z]/);
  });

  it('places each continuation slot AFTER the preceding tool_use (#4297 ordering preserved)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
    // Sentence-terminated fixtures so #4975 mid-word peel doesn't kick in --
    // the prior delta ends with `.` (non-word char) and the continuation
    // starts with a capital, matching a real paragraph break.
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'preamble.',
    });
    jest.runAllTimers();
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'toolu_a',
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'toolu_a',
      input: { command: 'ls' },
    });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'Summary.',
    });
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    // [response('preamble.'), tool, response('Summary.')]
    expect(ss.messages).toHaveLength(3);
    expect(ss.messages[0].type).toBe('response');
    expect(ss.messages[0].content).toBe('preamble.');
    expect(ss.messages[1].type).toBe('tool_use');
    expect(ss.messages[1].id).toBe('toolu_a');
    expect(ss.messages[2].type).toBe('response');
    expect(ss.messages[2].content).toBe('Summary.');
  });

  it('does not split when consecutive deltas arrive without an intervening tool', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'hello ',
    });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'world',
    });
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    // No tool ran -- single response slot with concatenated deltas
    expect(ss.messages).toHaveLength(1);
    expect(ss.messages[0].type).toBe('response');
    expect(ss.messages[0].content).toBe('hello world');
  });

  it('handles three or more post-tool continuation chunks via single-hop remap (no chain)', () => {
    // Successive continuation splits must overwrite the remap entry against
    // the ORIGINAL incoming messageId so the map stays bounded. If the remap
    // were instead chained (A -> A-cont-1 -> A-cont-2 -> A-cont-3), this
    // case would either drop deltas or require a transitive lookup.
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
    // Sentence-terminated fixtures so #4975 mid-word peel doesn't fire --
    // each delta ends with `.` so the prior slot terminates cleanly.
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'A.',
    });
    jest.runAllTimers();
    for (let i = 0; i < 3; i++) {
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: `toolu_${i}`,
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: `toolu_${i}`,
        input: { command: `cmd-${i}` },
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: `Cont-${i}.`,
      });
      jest.runAllTimers();
    }

    const ss = store.getState().sessionStates.s1;
    const responses = ss.messages.filter((m) => m.type === 'response');
    expect(responses).toHaveLength(4);
    expect(responses.map((r) => r.content)).toEqual(['A.', 'Cont-0.', 'Cont-1.', 'Cont-2.']);
  });

  it('does NOT split during replay -- server-reassembled history must stay intact', () => {
    // History is reassembled server-side: a single `stream_delta` carries the
    // entire post-tool tail in one chunk against the original messageId. If
    // the client split it again, replayed history would gain a phantom
    // continuation slot that never existed in the live turn. The guard at
    // `isSessionReplaying(...)` -- the store-core replay-window refcount since
    // #7497 -- skips the split for replaying sessions; this test pins that
    // behavior so it can't silently regress.
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Enter replay mode for s1 -- mirrors the live wire sequence: server emits
    // `history_replay_start` before streaming the cached transcript.
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });

    // Replay the same shape as the FIX test above (text -> tool -> text),
    // sharing one messageId. Without the replay guard, the second delta would
    // create a continuation slot.
    _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'preamble',
    });
    jest.runAllTimers();
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'toolu_a',
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'toolu_a',
      input: { command: 'ls' },
    });
    _testMessageHandler.handle({
      type: 'stream_delta',
      messageId: 'resp-1',
      sessionId: 's1',
      delta: 'summary',
    });
    jest.runAllTimers();

    const ss = store.getState().sessionStates.s1;
    const responses = ss.messages.filter((m) => m.type === 'response');
    // ONE response slot whose content is both deltas concatenated -- no
    // continuation slot was created because the session is replaying.
    expect(responses).toHaveLength(1);
    expect(responses[0].id).toBe('resp-1');
    expect(responses[0].content).toBe('preamblesummary');
  });

  // #4975 -- mid-word peel. When the LLM interrupts a text content block
  // to call a tool, the boundary can land inside a word (e.g. "Del"
  // before the tool, "egating" after). Without intervention the user
  // sees "Del" in one bubble, the tool bubble, then "egating..." in
  // another -- visually fragmented mid-word. The handler peels the
  // trailing partial word off the prior slot and seeds the continuation
  // buffer with it so the word reassembles in the post-tool bubble.
  //
  // #4999 follow-up -- the mid-sentence gate added on the post-#4889
  // split now coalesces these cases into a single bubble before the peel
  // runs, so the trailing-word and whitespace-led tests below now assert
  // the coalesced shape. The peel stays as defense-in-depth for the
  // sentence-boundary path (prior ends in `.` but the next word continues
  // mid-word, like `PR #3.Del` -> tool -> `egating`).
  describe('mid-word peel across tool boundary (#4975)', () => {
    it('coalesces mid-word splits into a single bubble (post-#4999 -- peel no longer needed for mid-word inside a sentence)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      // text "Starting Phase 1 — agent-review on PR #3.Del" -> tool ->
      // "egating...". The pre-tool content ends with `l` (mid-sentence),
      // so the mid-sentence gate from #4999 routes the post-tool delta
      // to the existing slot -- one bubble, no mid-word artifact possible.
      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Starting Phase 1 — agent-review on PR #3.Del',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Task',
        toolUseId: 'toolu_a',
        input: { description: 'agent-review' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'egating the deep review to an independent reviewer agent.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      // One coalesced bubble -- the word "Delegating" reads cleanly.
      expect(responses).toHaveLength(1);
      expect(responses[0].content).toBe(
        'Starting Phase 1 — agent-review on PR #3.Delegating the deep review to an independent reviewer agent.',
      );
    });

    it('coalesces mid-word splits even when prior content is still buffered (delta not yet flushed)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      // Skip jest.runAllTimers() so "PR #3.Del" stays in pendingDeltas
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'PR #3.Del',
      });
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Task',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'egating now.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      // Mid-sentence gate sees the buffered "PR #3.Del" ending in `l`
      // and routes the post-tool delta to the same bubble.
      expect(responses).toHaveLength(1);
      expect(responses[0].content).toBe('PR #3.Delegating now.');
    });

    it('does NOT peel when prior content ends at a sentence boundary (clean break)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Let me check chroxy before filing.',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: { command: 'gh issue list' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Filing now.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('Let me check chroxy before filing.');
      expect(responses[1].content).toBe('Filing now.');
    });

    it('coalesces when prior ends mid-sentence and incoming delta starts with whitespace (post-#4999)', () => {
      // Pre-#4999: this case (prior ends in word char `Running`, incoming
      // starts with whitespace) split into two bubbles to avoid moving a
      // complete word across the tool boundary. Post-#4999: the
      // mid-sentence gate sees `Running` is not a sentence terminator and
      // coalesces into one bubble -- the LLM emitted a single sentence
      // interrupted by a tool.
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      // Prior delta ends with `Running` (word char `g`).
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Starting Phase 1 — agent-review on PR #3 is up. Running',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Task',
        toolUseId: 'toolu_a',
        input: { description: 'agent-review' },
      });
      // Incoming delta starts with a space -- a normal word boundary but
      // mid-sentence (no terminator before the tool).
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: ' /full-review then /batch-merge.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      // One bubble -- the sentence "Running /full-review..." reads cleanly.
      expect(responses).toHaveLength(1);
      expect(responses[0].content).toBe(
        'Starting Phase 1 — agent-review on PR #3 is up. Running /full-review then /batch-merge.',
      );
    });

    it('coalesces when prior ends mid-sentence and incoming delta starts with non-terminator punctuation (post-#4999)', () => {
      // Mirror of the whitespace case -- `,`, `(`, `:` etc. are NOT
      // sentence terminators on the prior side, so the mid-sentence gate
      // coalesces. Note: a sentence terminator (`.`) on the INCOMING side
      // does not affect the gate; only the prior bubble's tail matters.
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Fetched PR',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      // Incoming starts with `.` then a new sentence -- but the prior
      // bubble itself ends mid-sentence (`R` is a word char), so coalesce.
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '. Next step: review.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(1);
      expect(responses[0].content).toBe('Fetched PR. Next step: review.');
    });
  });

  // #4999 -- mirror of dashboard tests. The mid-sentence gate prevents the
  // post-#4889 continuation split when the prior bubble's content doesn't
  // end at a sentence boundary, so a single sentence interrupted by a tool
  // call renders as ONE bubble (followed by the tool) rather than two
  // timestamped bubbles around the tool.
  describe('no split when prior bubble ends mid-sentence (#4999)', () => {
    it('coalesces text into a single bubble when prior content ends in a word char with whitespace-led continuation', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      // Repro from #4999.
      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Now the keyboard handler + render need updates (overlay + className + CSS',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Read',
        toolUseId: 'toolu_a',
        input: { file_path: '/x' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: ' vars).',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      const tools = ss.messages.filter((m) => m.type === 'tool_use');
      expect(responses).toHaveLength(1);
      expect(tools).toHaveLength(1);
      expect(responses[0].content).toBe(
        'Now the keyboard handler + render need updates (overlay + className + CSS vars).',
      );
    });

    it('STILL splits when prior content ends at a sentence boundary (paragraph break preserved, #4889)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Let me check chroxy before filing.',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: { command: 'gh issue list' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Filing now.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('Let me check chroxy before filing.');
      expect(responses[1].content).toBe('Filing now.');
    });

    it('coalesces when prior ends in an open paren and incoming starts mid-sentence', () => {
      // Defensive: punctuation that isn't a sentence terminator (open paren,
      // colon, comma) also indicates the sentence continues.
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'See the helper (',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Read',
        toolUseId: 'toolu_a',
        input: { file_path: '/x' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'utils.ts).',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(1);
      expect(responses[0].content).toBe('See the helper (utils.ts).');
    });

    it('STILL splits when prior ends in a question mark', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'What is the state of the PR?',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'It looks open.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('What is the state of the PR?');
      expect(responses[1].content).toBe('It looks open.');
    });

    it('STILL splits when prior ends in a sentence terminator wrapped in closing punctuation/quotes', () => {
      // Copilot review of #5011 -- a completed sentence followed by closing
      // punctuation (`.")`, `."`, `!'`, `?)`) was being treated as
      // mid-sentence because the gate only inspected the very last char.
      // Strip trailing closers before evaluating the terminator so the
      // #4889 paragraph split still fires.
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'He said "the build is done."',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Filing the report now.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('He said "the build is done."');
      expect(responses[1].content).toBe('Filing the report now.');
    });

    it('STILL splits when prior ends in a terminator wrapped in a closing paren', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '(see the docs for more.)',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Read',
        toolUseId: 'toolu_a',
        input: { file_path: '/x' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'Continuing with the next section.',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('(see the docs for more.)');
      expect(responses[1].content).toBe('Continuing with the next section.');
    });

    // #5014 -- unicode sentence terminators (CJK fullwidth + ideographic
    // full stop) must also satisfy the gate so paragraph splits are
    // preserved across a tool boundary in non-ASCII assistant output.
    it('STILL splits when prior ends in a fullwidth full stop (U+FF0E)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'ファイルを確認します．',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '次の段落です．',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('ファイルを確認します．');
      expect(responses[1].content).toBe('次の段落です．');
    });

    it('STILL splits when prior ends in a fullwidth exclamation mark (U+FF01)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'やった！',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '続行します．',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('やった！');
      expect(responses[1].content).toBe('続行します．');
    });

    it('STILL splits when prior ends in a fullwidth question mark (U+FF1F)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: 'これは正しいですか？',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '確認しました．',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('これは正しいですか？');
      expect(responses[1].content).toBe('確認しました．');
    });

    it('STILL splits when prior ends in an ideographic full stop (U+3002)', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '准备检查文件。',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '现在归档。',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('准备检查文件。');
      expect(responses[1].content).toBe('现在归档。');
    });

    // #5033 review -- composition: CJK terminator wrapped in a CJK closing
    // bracket must still satisfy the gate. The strip set drops `」` so the
    // gate sees `。` and the split fires.
    it('STILL splits when prior ends in a CJK terminator wrapped in a CJK closing bracket', () => {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '「ファイルを確認します。」',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start',
        messageId: 'toolu_a',
        sessionId: 's1',
        tool: 'Bash',
        toolUseId: 'toolu_a',
        input: {},
      });
      _testMessageHandler.handle({
        type: 'stream_delta',
        messageId: 'resp-1',
        sessionId: 's1',
        delta: '次の段落です．',
      });
      jest.runAllTimers();

      const ss = store.getState().sessionStates.s1;
      const responses = ss.messages.filter((m) => m.type === 'response');
      expect(responses).toHaveLength(2);
      expect(responses[0].content).toBe('「ファイルを確認します。」');
      expect(responses[1].content).toBe('次の段落です．');
    });
  });
});

describe('stream_end handler', () => {
  beforeEach(() => {
    clearDeltaBuffers();
    clearPermissionSplits();
  });

  it('clears streamingMessageId and flushes pending deltas', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'stream_start', messageId: 'msg-1', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'stream_delta', messageId: 'msg-1', sessionId: 's1', delta: 'Final text' });
    _testMessageHandler.handle({ type: 'stream_end', messageId: 'msg-1', sessionId: 's1' });

    const ss = store.getState().sessionStates.s1;
    expect(ss.streamingMessageId).toBeNull();
    // Buffered delta flushed synchronously on stream_end
    const msg = ss.messages.find((m) => m.id === 'msg-1');
    expect(msg?.content).toBe('Final text');
  });
});

describe('tool_start handler', () => {
  it('adds a tool_use message to session state', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'tool-1',
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'use-1',
      input: { command: 'ls' },
    });

    const ss = store.getState().sessionStates.s1;
    expect(ss.messages).toHaveLength(1);
    expect(ss.messages[0]).toMatchObject({
      id: 'tool-1',
      type: 'tool_use',
      tool: 'Bash',
      toolUseId: 'use-1',
    });
    expect(ss.messages[0].content).toContain('ls');
  });

  // Regression for #3163: when a turn opens with a tool (no preamble text →
  // no stream_start), streamingMessageId is still 'pending' from sendInput.
  // The 5-second safety timer in sendInput would otherwise clear it, hiding
  // the stop button for the rest of the tool execution. tool_start must bump
  // streamingMessageId out of 'pending' so the safety timer no-ops.
  it('bumps streamingMessageId out of "pending" when the turn opens with a tool (#3163)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [], streamingMessageId: 'pending' },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'toolu_first',
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'toolu_first',
      input: { command: 'ls' },
    });

    const ss = store.getState().sessionStates.s1;
    // streamingMessageId is bumped to the tool bubble's id, which matches the
    // wire messageId when one is provided.
    expect(ss.streamingMessageId).toBe(ss.messages[0].id);
    expect(ss.streamingMessageId).toBe('toolu_first');
    expect(ss.streamingMessageId).not.toBe('pending');
  });

  it('does NOT overwrite streamingMessageId when stream_start has already fired', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [], streamingMessageId: 'msg-real' },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'toolu_after_text',
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'toolu_after_text',
      input: { command: 'ls' },
    });

    const ss = store.getState().sessionStates.s1;
    expect(ss.streamingMessageId).toBe('msg-real');
  });

  it('bumps off "pending" using the synthesized tool bubble id when tool_start has no messageId', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [], streamingMessageId: 'pending' },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'tool_start',
      // messageId omitted (defensive — Anthropic API always provides it, but
      // the wire schema treats it as required without runtime enforcement)
      sessionId: 's1',
      tool: 'Bash',
      toolUseId: 'toolu_no_msgid',
      input: { command: 'ls' },
    });

    const ss = store.getState().sessionStates.s1;
    // sharedToolStart synthesizes a 'tool-N-<ts>' id when msg.messageId is
    // missing, and we bump streamingMessageId to that exact id so it always
    // matches a real message in state. No separate sentinel needed.
    expect(ss.messages).toHaveLength(1);
    expect(ss.streamingMessageId).toBe(ss.messages[0].id);
    expect(ss.streamingMessageId).not.toBe('pending');
    expect(ss.streamingMessageId).toMatch(/^tool-\d+-\d+$/);
  });
});

// Regression for #3171: when the Agent SDK shuts down abnormally, agent_idle
// can fire without a closing stream_end/result. Pre-#3171 the only paths that
// cleared streamingMessageId mid-turn were stream_end, result, disconnect, or
// a subsequent stream_start/tool_start — none of which arrive in this corner.
// The 5s safety timer in sendInput used to recover this case but was bypassed
// by #3170. agent_idle is now the recovery hook: it must clear streamingMessageId
// so the stop button hides.
describe('agent_idle handler (#3171)', () => {
  it('clears streamingMessageId when agent_idle fires mid-stream', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [], streamingMessageId: 'msg-active', isIdle: false },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'agent_idle', sessionId: 's1' });

    const ss = store.getState().sessionStates.s1;
    expect(ss.isIdle).toBe(true);
    expect(ss.streamingMessageId).toBeNull();
  });

  it('also clears the "pending" sentinel left by sendInput on abnormal shutdown', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [], streamingMessageId: 'pending', isIdle: false },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'agent_idle', sessionId: 's1' });

    const ss = store.getState().sessionStates.s1;
    expect(ss.streamingMessageId).toBeNull();
  });
});

describe('tool_result handler', () => {
  it('patches the matching tool_use message with the result', () => {
    const toolMsg = {
      id: 'tool-1',
      type: 'tool_use' as const,
      content: 'Bash: ls',
      toolUseId: 'use-1',
      timestamp: 1,
    };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [toolMsg] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'tool_result',
      sessionId: 's1',
      toolUseId: 'use-1',
      result: 'file1.txt\nfile2.txt',
    });

    const ss = store.getState().sessionStates.s1;
    expect(ss.messages[0].toolResult).toBe('file1.txt\nfile2.txt');
  });

  it('skips when toolUseId is missing', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() => {
      _testMessageHandler.handle({ type: 'tool_result', sessionId: 's1' });
    }).not.toThrow();
  });
});

describe('result handler', () => {
  beforeEach(() => {
    clearDeltaBuffers();
  });

  it('clears streamingMessageId and sets context usage', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          streamingMessageId: 'msg-1',
          messages: [{ id: 'msg-1', type: 'response' as const, content: 'done', timestamp: 1 }],
        },
      },

      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'result',
      sessionId: 's1',
      usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 },
      cost: 0.002,
      duration: 1500,
    });

    const ss = store.getState().sessionStates.s1;
    expect(ss.streamingMessageId).toBeNull();
    expect(ss.contextUsage).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cacheCreation: 10,
      cacheRead: 5,
    });
    expect(ss.lastResultCost).toBe(0.002);
    expect(ss.lastResultDuration).toBe(1500);
    // #6769: no `contextOccupancy` wire field on this result → no occupancy
    // snapshot (billing usage must never fabricate one).
    expect(ss.contextOccupancy).toBeNull();
  });

  // #6769: the occupancy snapshot persists across turns — a result carrying
  // one sets it, and a later result WITHOUT one keeps the previous snapshot
  // instead of blanking the meter.
  it('sets contextOccupancy from the wire snapshot and persists it across snapshot-less results (#6769)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState() } },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'result',
      sessionId: 's1',
      usage: { input_tokens: 100, output_tokens: 50 },
      contextOccupancy: {
        totalTokens: 110_000,
        maxTokens: 200_000,
        autoCompactThreshold: 167_000,
        isAutoCompactEnabled: true,
        source: 'context-usage-api',
      },
      cost: 0.002,
      duration: 1500,
    });
    expect(store.getState().sessionStates.s1.contextOccupancy).toEqual({
      totalTokens: 110_000,
      maxTokens: 200_000,
      autoCompactThreshold: 167_000,
      isAutoCompactEnabled: true,
      source: 'context-usage-api',
    });

    // A later result with billing usage but NO snapshot keeps the meter.
    _testMessageHandler.handle({
      type: 'result',
      sessionId: 's1',
      usage: { input_tokens: 40, output_tokens: 20 },
      cost: 0.001,
      duration: 900,
    });
    expect(store.getState().sessionStates.s1.contextOccupancy).toEqual({
      totalTokens: 110_000,
      maxTokens: 200_000,
      autoCompactThreshold: 167_000,
      isAutoCompactEnabled: true,
      source: 'context-usage-api',
    });

    // A post-compaction snapshot steps the value DOWN.
    _testMessageHandler.handle({
      type: 'result',
      sessionId: 's1',
      usage: { input_tokens: 10, output_tokens: 5 },
      contextOccupancy: { totalTokens: 40_000, maxTokens: 200_000, autoCompactThreshold: 167_000, isAutoCompactEnabled: true, source: 'context-usage-api' },
      cost: 0.001,
      duration: 800,
    });
    expect(store.getState().sessionStates.s1.contextOccupancy?.totalTokens).toBe(40_000);
  });
});

describe('permission_resolved handler', () => {
  it('marks the permission prompt as answered in session state', () => {
    const permMsg = {
      id: 'perm-1',
      type: 'prompt' as const,
      content: 'Allow bash?',
      requestId: 'req-1',
      timestamp: 1,
    };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: [permMsg] } },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_resolved',
      requestId: 'req-1',
      decision: 'allow',
    });

    const ss = store.getState().sessionStates.s1;
    const msg = ss.messages.find((m) => m.requestId === 'req-1');
    expect(msg?.answered).toBe('allow');
    expect(msg?.options).toBeUndefined();
  });

  it('searches all session states for the matching requestId', () => {
    const permMsg = {
      id: 'perm-2',
      type: 'prompt' as const,
      content: 'Allow write?',
      requestId: 'req-2',
      timestamp: 1,
    };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'Active' } as any,
        { sessionId: 's2', name: 'Background' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: { ...createEmptySessionState(), messages: [permMsg] },
      },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_resolved',
      requestId: 'req-2',
      decision: 'deny',
    });

    const msg = store.getState().sessionStates.s2.messages.find((m) => m.requestId === 'req-2');
    expect(msg?.answered).toBe('deny');
  });

  it('is a no-op when requestId not in any session state', () => {
    const store = createMockStore({
      activeSessionId: null,
      sessions: [],
      sessionStates: {},
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Should not throw when no session has the requestId
    _testMessageHandler.handle({
      type: 'permission_resolved',
      requestId: 'req-nonexistent',
      decision: 'allowAlways',
    });

    // No sessions, so nothing to check — just verifying no crash
    expect(store.getState().sessionStates).toEqual({});
  });

  it('clears matching sessionNotification when permission is resolved', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      sessionNotifications: [
        { requestId: 'req-notif', sessionId: 's1', message: 'Allow bash?' } as any,
        { requestId: 'other-req', sessionId: 's1', message: 'Other' } as any,
      ],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_resolved',
      requestId: 'req-notif',
      decision: 'allow',
    });

    const notifs = store.getState().sessionNotifications;
    expect(notifs).toHaveLength(1);
    expect(notifs[0].requestId).toBe('other-req');
  });
});

describe('permission_expired handler', () => {
  it('clears matching sessionNotification when permission expires', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          messages: [
            {
              id: 'perm-exp',
              type: 'prompt' as const,
              content: 'Allow bash?',
              requestId: 'req-exp',
              timestamp: 1,
            },
          ],
        },
      },

      sessionNotifications: [
        { requestId: 'req-exp', sessionId: 's1', message: 'Allow bash?' } as any,
        { requestId: 'keep-me', sessionId: 's1', message: 'Other' } as any,
      ],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_expired',
      requestId: 'req-exp',
      sessionId: 's1',
      message: 'timed out',
    });

    const notifs = store.getState().sessionNotifications;
    expect(notifs).toHaveLength(1);
    expect(notifs[0].requestId).toBe('keep-me');
  });

  // #7380 — the #2833 race, which #7375 made routine: permission_expired now
  // fires whenever a claude-cli turn dies (mode switch, model switch, Stop,
  // crash), not only on the five-minute timeout. So "user answered, then the
  // prompt expired" is common rather than rare, and on a phone over a cellular
  // tunnel the in-flight window is wide.
  const EXPIRED_NOTE = '(Expired — this permission was already handled or timed out)';

  function storeWithPrompt(answered?: string) {
    return createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          messages: [
            {
              id: 'perm-race',
              type: 'prompt' as const,
              content: 'Bash: rm -rf /tmp/x',
              requestId: 'req-race',
              timestamp: 1,
              ...(answered !== undefined ? { answered } : {}),
            },
          ],
        },
      },
      sessionNotifications: [{ requestId: 'req-race', sessionId: 's1', message: 'Bash?' } as any],
    });
  }

  // A `.find()` that misses would otherwise make every assertion below read as
  // `undefined` — silently passing a `not.toContain`. Make the miss the failure.
  function promptIn(messages: any[], requestId = 'req-race') {
    const found = messages.find((m: any) => m.requestId === requestId);
    if (!found) throw new Error(`no prompt with requestId=${requestId} in ${messages.length} messages`);
    return found;
  }

  function expire(store: ReturnType<typeof createMockStore>) {
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    _testMessageHandler.handle({
      type: 'permission_expired',
      requestId: 'req-race',
      sessionId: 's1',
      message: 'permission response could not be routed (expired/handled)',
    });
    return store.getState().sessionStates.s1.messages;
  }

  it('suppresses the expiry note for a prompt the user already answered', () => {
    // The bug: the user taps Allow, the turn is killed while the response is in
    // flight, and the app tells them their permission "was already handled or
    // timed out" — on a prompt they successfully answered.
    const messages = expire(storeWithPrompt('allow'));

    const prompt = promptIn(messages);
    expect(prompt.content).toBe('Bash: rm -rf /tmp/x');
    expect(prompt.content).not.toContain(EXPIRED_NOTE);
    // and the decision token survives untouched — it is a DECISION (#6222/#6223),
    // and no expiry retroactively unmakes it
    expect(prompt.answered).toBe('allow');
  });

  it('surfaces the shared reassurance instead of swallowing the event', () => {
    // The app has no toast by design (#4878/#4879), so it says it in the
    // transcript. Same words as the dashboard's info toast, from the same
    // constant — which is the only way "the same reassurance" is a fact.
    const messages = expire(storeWithPrompt('allow'));

    const notice = messages.filter((m: any) => m.type === 'system');
    expect(notice).toHaveLength(1);
    expect(notice[0].content).toBe(PERMISSION_ALREADY_ANSWERED_NOTICE);
    expect(PERMISSION_ALREADY_ANSWERED_NOTICE).toBe(
      'Already answered — your response was already recorded'
    );
  });

  it('POSITIVE CONTROL: an UNANSWERED prompt still gets the expiry note', () => {
    // Without this the suppression could be unconditional — every assertion
    // above would pass just as well with the note deleted outright, which is the
    // "denies everything" false-safety shape (#7273).
    const messages = expire(storeWithPrompt(undefined));

    const prompt = promptIn(messages);
    expect(prompt.content).toBe(`Bash: rm -rf /tmp/x\n${EXPIRED_NOTE}`);
    expect(prompt.options).toBeUndefined();
    expect(messages.filter((m: any) => m.type === 'system')).toHaveLength(0);
  });

  it('drains the banner on BOTH paths — the request is over either way', () => {
    for (const answered of ['allow', undefined]) {
      const store = storeWithPrompt(answered);
      expire(store);
      // (jest's expect takes no message arg — the loop label lives in the array)
      expect([String(answered), store.getState().sessionNotifications.length]).toEqual([
        String(answered),
        0,
      ]);
    }
  });

  it("REVIEW: a replay-stamped '(resolved)' prompt is NOT treated as answered", () => {
    // history_replay_end blanket-stamps `answered: '(resolved)'` on every
    // unanswered prompt in the active session. That placeholder is not a
    // decision, and an `answered !== undefined` gate — the first draft of this
    // fix — could not tell the two apart. A prompt nobody answered would then be
    // told "your response was already recorded" AND lose its expiry note.
    const messages = expire(storeWithPrompt('(resolved)'));

    const prompt = promptIn(messages);
    expect(prompt.content).toBe(`Bash: rm -rf /tmp/x\n${EXPIRED_NOTE}`);
    expect(messages.filter((m: any) => m.type === 'system')).toHaveLength(0);
  });

  it('accepts every real decision token, and nothing else', () => {
    // Pinned against the token list itself, so widening the enum without
    // revisiting this gate is a visible change rather than a silent one.
    for (const token of PERMISSION_DECISION_TOKENS) {
      const prompt = promptIn(expire(storeWithPrompt(token)));
      expect([token, prompt.content]).toEqual([token, 'Bash: rm -rf /tmp/x']);
    }
    for (const notADecision of ['(resolved)', '', 'allowed', 'yes']) {
      const prompt = promptIn(expire(storeWithPrompt(notADecision)));
      expect([notADecision, prompt.content]).toEqual([
        notADecision,
        `Bash: rm -rf /tmp/x\n${EXPIRED_NOTE}`,
      ]);
    }
  });

  it('REVIEW: an expired UNANSWERED prompt stops counting as live (#7335 mobile half)', () => {
    // `isLivePermissionPrompt` requires `expiresAt > now`; clearing `options`
    // never touched it, so a dead prompt went on driving SessionPicker's pending
    // badge and usePermissionAnnouncer for the rest of its five minutes.
    const store = storeWithPrompt(undefined);
    store.setState((st: any) => ({
      sessionStates: {
        ...st.sessionStates,
        s1: {
          ...st.sessionStates.s1,
          messages: st.sessionStates.s1.messages.map((m: any) => ({
            ...m,
            expiresAt: Date.now() + 5 * 60_000,
          })),
        },
      },
    }));
    // precondition: it IS live before the expiry arrives, or this proves nothing
    expect(isLivePermissionPrompt(promptIn(store.getState().sessionStates.s1.messages), Date.now()))
      .toBe(true);

    const messages = expire(store);

    const prompt = promptIn(messages);
    expect(isLivePermissionPrompt(prompt, Date.now())).toBe(false);
    // and `answered` stays unset — it is a DECISION token, and none was made
    expect(prompt.answered).toBeUndefined();
  });

  it('REVIEW: a burst of expiries writes ONE notice, not N identical lines', () => {
    // A single turn death expires every permission it was holding, so these
    // arrive together. The old in-place mutation could not stack; appending can.
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: {
          ...createEmptySessionState(),
          messages: ['a', 'b', 'c'].map((k) => ({
            id: `perm-${k}`,
            type: 'prompt' as const,
            content: `Bash: ${k}`,
            requestId: `req-${k}`,
            timestamp: 1,
            answered: 'allow',
          })),
        },
      },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    for (const k of ['a', 'b', 'c']) {
      _testMessageHandler.handle({
        type: 'permission_expired',
        requestId: `req-${k}`,
        sessionId: 's1',
        message: 'turn died',
      });
    }

    const notices = store
      .getState()
      .sessionStates.s1.messages.filter((m: any) => m.type === 'system');
    expect(notices).toHaveLength(1);
    expect(notices[0].content).toBe(PERMISSION_ALREADY_ANSWERED_NOTICE);
  });

  it('sees an answer recorded in a NON-active session (push-notification path)', () => {
    // markPromptAnsweredByRequestId walks every session because a prompt can be
    // answered from a push notification while another session is active. A gate
    // that only looked at the target session would miss exactly that case.
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any, { sessionId: 's2', name: 'S2' } as any],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: {
          ...createEmptySessionState(),
          messages: [
            {
              id: 'perm-bg',
              type: 'prompt' as const,
              content: 'Bash: ls',
              requestId: 'req-race',
              timestamp: 1,
              answered: 'allow',
            },
          ],
        },
      },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    _testMessageHandler.handle({
      type: 'permission_expired',
      requestId: 'req-race',
      sessionId: 's2',
      message: 'expired',
    });

    const prompt = promptIn(store.getState().sessionStates.s2.messages);
    expect(prompt.content).toBe('Bash: ls');
  });
});

describe('permission_request message handler', () => {
  it('adds a prompt message to the session with options populated', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1', provider: 'claude-sdk' } as any],
      sessionStates: { s1: createEmptySessionState() },
      availableProviders: [{ name: 'claude-sdk', capabilities: { sessionRules: true } } as any],

      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-1',
      tool: 'Write',
      description: '/tmp/test.txt',
      input: { path: '/tmp/test.txt' },
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].type).toBe('prompt');
    expect(msgs[0].requestId).toBe('perm-1');
    // #6771: a rule-supporting provider also gets the "Always allow (project)" option.
    expect(msgs[0].options).toHaveLength(4);
    expect(msgs[0].options!.map((o: any) => o.value)).toEqual(['allow', 'deny', 'allowSession', 'allowAlways']);
  });

  // #8357: the provider's tool-use id pairs an AskUserQuestion permission with its
  // question card. It lands on `permissionToolUseId`, NEVER `toolUseId`: a
  // re-delivered `user_question` revives the prompt carrying its `toolUseId`.
  it.each([
    ['present', { toolUseId: 'toolu_ask' }, 'toolu_ask'],
    ['absent (an older server)', {}, undefined],
  ])('carries the tool-use id (%s) onto the prompt as permissionToolUseId (#8357)', (_label, extra, expected) => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-ask',
      tool: 'AskUserQuestion',
      description: 'x',
      input: {},
      ...extra,
    });

    const msg = store.getState().sessionStates.s1.messages[0];
    expect(msg.permissionToolUseId).toBe(expected);
    expect(msg.toolUseId).toBeUndefined();
  });

  // #8357: a re-sent request (a reconnect resend) updates the held card in place;
  // it must also supply the pairing id a card created without one is missing.
  it('a re-sent request supplies the tool-use id to the card already held (#8357)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();
    const frame = { type: 'permission_request', sessionId: 's1', requestId: 'perm-ask', tool: 'AskUserQuestion', description: 'x', input: {} };
    _testMessageHandler.handle(frame);
    expect(store.getState().sessionStates.s1.messages[0].permissionToolUseId).toBeUndefined();
    _testMessageHandler.handle({ ...frame, toolUseId: 'toolu_ask' });
    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].permissionToolUseId).toBe('toolu_ask');
    expect(msgs[0].toolUseId).toBeUndefined();
  });

  // #7974: the floor verdict (#7971) is carried onto the prompt so the card can
  // show a "protected path" marker. Only the three wire shapes matter: true,
  // false, and absent (an older server).
  it.each([
    ['true', { floored: true }, true],
    ['false', { floored: false }, false],
    ['absent', {}, undefined],
  ])('carries floored (%s) onto the prompt message (#7974)', (_label, extra, expected) => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-floor',
      tool: 'Write',
      description: '.git/hooks/pre-commit',
      input: { path: '.git/hooks/pre-commit' },
      ...extra,
    });

    expect(store.getState().sessionStates.s1.messages[0].floored).toBe(expected);
  });

  it('refreshes floored when a held prompt is re-sent (#7974)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();
    const frame = { type: 'permission_request', sessionId: 's1', requestId: 'perm-floor-2', tool: 'Read', description: '.env' };

    _testMessageHandler.handle({ ...frame });
    expect(store.getState().sessionStates.s1.messages[0].floored).toBeUndefined();
    _testMessageHandler.handle({ ...frame, floored: true });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].floored).toBe(true);
  });

  // #3072: when the active session's provider does not declare the
  // sessionRules capability, the "Allow for Session" option must be
  // omitted entirely (the server would reject the follow-up
  // set_permission_rules with "not supported").
  it('omits the allowSession option when the active provider lacks the sessionRules capability', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1', provider: 'codex' } as any],
      sessionStates: { s1: createEmptySessionState() },
      availableProviders: [{ name: 'codex', capabilities: { sessionRules: false } } as any],

      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-2',
      tool: 'Read',
      description: '/etc/hosts',
      input: { path: '/etc/hosts' },
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].options).toHaveLength(2);
    expect(msgs[0].options!.map((o: any) => o.value)).toEqual(['allow', 'deny']);
  });

  it('omits the allowSession option when provider info is missing entirely (fail-closed)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any], // no provider field
      sessionStates: { s1: createEmptySessionState() },
      availableProviders: [],

      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-3',
      tool: 'Read',
      description: 't',
      input: {},
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs[0].options!.map((o: any) => o.value)).toEqual(['allow', 'deny']);
  });

  it('creates the owning session state and routes the prompt there when that session is NOT loaded (#5693)', () => {
    // 's-bg' asks while 's-active' is focused and 's-bg' has no hydrated state.
    // Containment fix: the handler creates s-bg's (tab-invisible) state and
    // routes the prompt there — the app previously dropped it or routed to the
    // active session. The active session must stay clean.
    const store = createMockStore({
      activeSessionId: 's-active',
      sessions: [
        { sessionId: 's-active', name: 'A', provider: 'claude-sdk' } as any,
        { sessionId: 's-bg', name: 'B', provider: 'claude-sdk' } as any,
      ],
      sessionStates: { 's-active': createEmptySessionState() }, // NO s-bg
      availableProviders: [{ name: 'claude-sdk', capabilities: { sessionRules: true } } as any],
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's-bg',
      requestId: 'perm-unloaded',
      tool: 'Bash',
      input: { command: 'rm -rf /tmp/x' },
      remainingMs: 300000,
    });

    const state = store.getState();
    expect(state.sessionStates['s-bg']).toBeDefined();
    const bgPrompt = state.sessionStates['s-bg'].messages.find((m: any) => m.type === 'prompt');
    expect(bgPrompt).toBeDefined();
    expect(bgPrompt!.originSessionId).toBe('s-bg');
    // The focused tab must NOT have received the background session's prompt.
    expect(state.sessionStates['s-active'].messages.find((m: any) => m.type === 'prompt')).toBeUndefined();
    // Tab-invisibility: ensuring s-bg's state must not register a phantom tab —
    // tabs derive from `sessions` (unchanged), not the `sessionStates` keys.
    expect(state.sessions).toHaveLength(2);
  });

  // #8328 — the server re-sends a session's pending permissions after a replay
  // (a `switch_session` full-rebuild swap drops the live card, and the frame is
  // transient so history cannot restore it). The re-send must update the card
  // in place by requestId and must still render an answerable prompt when it
  // lands AFTER `history_replay_end`.
  it('a re-sent permission_request after a full-rebuild replay restores exactly one answerable prompt (#8328)', () => {
    resetReplayReconcile({ clearCursors: true });
    const store = createMockStore({
      activeSessionId: 's-bg',
      sessions: [{ sessionId: 's-bg', name: 'B', provider: 'claude-sdk' } as any],
      sessionStates: { 's-bg': createEmptySessionState() },
      availableProviders: [{ name: 'claude-sdk', capabilities: { sessionRules: true } } as any],
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();
    const frame = (extra: Record<string, unknown> = {}) => ({
      type: 'permission_request',
      sessionId: 's-bg',
      requestId: 'perm-resend',
      tool: 'Bash',
      input: { command: 'gh pr checks' },
      remainingMs: 300000,
      ...extra,
    });
    const prompts = () => store.getState().sessionStates['s-bg'].messages.filter((m: any) => m.type === 'prompt');

    // Live card, then a duplicate delivery: one card, not two.
    _testMessageHandler.handle(frame());
    _testMessageHandler.handle(frame({ remainingMs: 120000 }));
    expect(prompts()).toHaveLength(1);

    // switch_session's forceFull replay swaps the card away (premise of #8328).
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's-bg', fullHistory: true });
    _testMessageHandler.handle({ type: 'response', sessionId: 's-bg', content: 'earlier turn', historySeq: 1, timestamp: 1 });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's-bg' });
    expect(prompts()).toHaveLength(0);

    // The server's per-session re-send, after the end frame.
    _testMessageHandler.handle(frame());
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0].requestId).toBe('perm-resend');
    expect(prompts()[0].answered).toBeUndefined();
    expect(prompts()[0].options!.map((o: any) => o.value)).toEqual(['allow', 'deny', 'allowSession', 'allowAlways']);
    resetReplayReconcile({ clearCursors: true });
  });

  it('sets expiresAt from remainingMs', () => {
    const before = Date.now();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-2',
      tool: 'Bash',
      description: 'ls',
      remainingMs: 60_000,
    });

    const msg = store.getState().sessionStates.s1.messages[0];
    expect(msg.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
  });

  // #3122: prior `${tool}: ${description}` template produced a literal
  // "Tool: undefined" when description was missing. New behaviour: render
  // just the tool name when description is missing.
  it('renders just the tool name when description is missing (#3122)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-no-desc',
      tool: 'Bash',
      // description intentionally omitted
      input: { command: 'ls' },
    });

    const msg = store.getState().sessionStates.s1.messages[0];
    expect(msg.content).toBe('Bash');
    expect(msg.content).not.toContain('undefined');
  });

  it('falls back to "Permission required" when both tool and description are missing (#3122)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    clearPermissionSplits();

    _testMessageHandler.handle({
      type: 'permission_request',
      sessionId: 's1',
      requestId: 'perm-bare',
    });

    const msg = store.getState().sessionStates.s1.messages[0];
    expect(msg.content).toBe('Permission required');
  });
});

describe('session_context handler', () => {
  it('updates sessionContext with git info from server snapshot', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'session_context',
      sessionId: 's1',
      gitBranch: 'feat/my-branch',
      gitDirty: 2,
      gitAhead: 1,
      projectName: 'my-project',
    });

    const ctx = store.getState().sessionStates.s1.sessionContext;
    expect(ctx).not.toBeNull();
    expect(ctx!.gitBranch).toBe('feat/my-branch');
    expect(ctx!.gitDirty).toBe(2);
    expect(ctx!.gitAhead).toBe(1);
    expect(ctx!.projectName).toBe('my-project');
  });

  it('does nothing when sessionId is not in sessionStates', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() => {
      _testMessageHandler.handle({
        type: 'session_context',
        sessionId: 'unknown-session',
        gitBranch: 'main',
        gitDirty: 0,
        gitAhead: 0,
        projectName: 'proj',
      });
    }).not.toThrow();

    // s1's sessionContext remains untouched
    expect(store.getState().sessionStates.s1.sessionContext).toBeNull();
  });
});

describe('user_question handler', () => {
  it('adds a prompt message with question text and options', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'user_question',
      sessionId: 's1',
      toolUseId: 'q-use-1',
      questions: [{ question: 'Which approach?', options: [{ label: 'Option A' }, { label: 'Option B' }] }],
    });

    const msgs = store.getState().sessionStates.s1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].type).toBe('prompt');
    expect(msgs[0].content).toBe('Which approach?');
    // #3746: shared handler appends an "Other" sentinel after model options
    expect(msgs[0].options).toHaveLength(3);
    expect(msgs[0].options![0].label).toBe('Option A');
    expect(msgs[0].options![1].label).toBe('Option B');
    expect(msgs[0].options![2]).toEqual({ label: 'Other', value: '__chroxy_other__' });
    expect(msgs[0].toolUseId).toBe('q-use-1');
  });

  it('skips when questions array is empty', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },

      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'user_question', sessionId: 's1', questions: [] });

    expect(store.getState().sessionStates.s1.messages).toHaveLength(0);
  });
});

describe('permission_rules_updated handler', () => {
  it('stores rules in session state', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_rules_updated',
      sessionId: 's1',
      rules: [{ tool: 'Bash', decision: 'allow' }],
    });

    expect(store.getState().sessionStates.s1.sessionRules).toEqual([
      { tool: 'Bash', decision: 'allow' },
    ]);
  });

  it('replaces existing rules with the incoming set', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), sessionRules: [{ tool: 'Write', decision: 'allow' }] },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_rules_updated',
      sessionId: 's1',
      rules: [
        { tool: 'Write', decision: 'allow' },
        { tool: 'Bash', decision: 'allow' },
      ],
    });

    expect(store.getState().sessionStates.s1.sessionRules).toHaveLength(2);
    expect(store.getState().sessionStates.s1.sessionRules![1].tool).toBe('Bash');
  });

  it('stores empty rules array when rules is empty', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), sessionRules: [{ tool: 'Bash', decision: 'allow' }] },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_rules_updated',
      sessionId: 's1',
      rules: [],
    });

    expect(store.getState().sessionStates.s1.sessionRules).toEqual([]);
  });

  it('falls back to activeSessionId when sessionId is missing', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_rules_updated',
      rules: [{ tool: 'Read', decision: 'allow' }],
    });

    expect(store.getState().sessionStates.s1.sessionRules).toEqual([
      { tool: 'Read', decision: 'allow' },
    ]);
  });

  it('does not crash when rules field is missing', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() => {
      _testMessageHandler.handle({
        type: 'permission_rules_updated',
        sessionId: 's1',
      });
    }).not.toThrow();

    expect(store.getState().sessionStates.s1.sessionRules).toEqual([]);
  });
});

describe('permission_timeout handler', () => {
  beforeEach(() => {
    useNotificationStore.getState().reset();
  });

  it('adds a server error banner when permission times out', () => {
    const promptMsg = {
      id: 'p1',
      type: 'prompt' as const,
      content: 'Allow Read file?',
      requestId: 'req-123',
      timestamp: 1,
    };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [promptMsg] },
      },
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_timeout',
      requestId: 'req-123',
      tool: 'Read',
      sessionId: 's1',
    });

    const state = store.getState();
    expect(state.serverErrors).toHaveLength(1);
    expect(state.serverErrors[0].category).toBe('permission');
    expect(state.serverErrors[0].recoverable).toBe(true);
    expect(state.serverErrors[0].message).toMatch(/auto-denied/i);
    expect(state.serverErrors[0].message).toMatch(/Read/);
    // useNotificationStore must also receive the error for the Settings badge
    const notifErrors = useNotificationStore.getState().serverErrors;
    expect(notifErrors).toHaveLength(1);
    expect(notifErrors[0].id).toBe(state.serverErrors[0].id);
  });

  it('marks prompt message as timed out in session messages', () => {
    const promptMsg = {
      id: 'p1',
      type: 'prompt' as const,
      content: 'Allow Write file?',
      requestId: 'req-456',
      options: [{ label: 'Allow', value: 'allow' }],
      timestamp: 1,
    };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: [promptMsg] },
      },
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_timeout',
      requestId: 'req-456',
      tool: 'Write',
      sessionId: 's1',
    });

    const state = store.getState();
    const updatedMsg = state.sessionStates.s1.messages.find((m: any) => m.id === 'p1');
    expect(updatedMsg).toBeDefined();
    expect(updatedMsg!.content).toMatch(/Auto-denied/);
    expect(updatedMsg!.options).toBeUndefined();
  });

  it('dismisses matching session notification banner when permission times out', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      serverErrors: [],
      sessionNotifications: [
        {
          id: 'notif-1',
          sessionId: 's2',
          sessionName: 'S2',
          eventType: 'permission' as const,
          message: 'permission needed',
          requestId: 'req-789',
          timestamp: 1,
        },
      ],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_timeout',
      requestId: 'req-789',
      tool: 'Bash',
      sessionId: 's1',
    });

    const state = store.getState();
    expect(state.sessionNotifications).toHaveLength(0);
  });

  it('scans all session states for the prompt, not just active/msg session', () => {
    // Prompt lives in s2, but msg.sessionId points to s1
    const promptInS2 = {
      id: 'p2',
      type: 'prompt' as const,
      content: 'Allow Glob?',
      requestId: 'req-cross',
      options: [{ label: 'Allow', value: 'allow' }],
      timestamp: 1,
    };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: createEmptySessionState(),
        s2: { ...createEmptySessionState(), messages: [promptInS2] },
      },
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_timeout',
      requestId: 'req-cross',
      tool: 'Glob',
      sessionId: 's1', // wrong session — handler should find it in s2
    });

    const state = store.getState();
    const updated = state.sessionStates.s2.messages.find((m: any) => m.id === 'p2');
    expect(updated).toBeDefined();
    expect(updated!.content).toMatch(/Auto-denied/);
    expect(updated!.options).toBeUndefined();
  });

  it('uses "permission" fallback when msg.tool is not a string', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'permission_timeout',
      tool: { nested: 'object' }, // non-string
    });

    const error = store.getState().serverErrors[0];
    expect(error.message).toMatch(/permission/);
    // Should NOT show '[object Object]' in banner
    expect(error.message).not.toMatch(/\[object/i);
  });

  it('does not crash when requestId is missing', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() => {
      _testMessageHandler.handle({
        type: 'permission_timeout',
        tool: 'Read',
      });
    }).not.toThrow();

    // Should still add a server error even without requestId
    expect(store.getState().serverErrors).toHaveLength(1);
  });
});

describe('error handler', () => {
  it('does not throw when receiving an error message', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() => {
      _testMessageHandler.handle({
        type: 'error',
        requestId: 'req-abc',
        code: 'HANDLER_ERROR',
        message: 'Something went wrong on the server',
      });
    }).not.toThrow();
  });

  it('shows an alert with the error message', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'error',
      requestId: null,
      code: 'HANDLER_ERROR',
      message: 'Checkpoint creation failed',
    });

    expect(Alert.alert).toHaveBeenCalledWith('Server Error', 'Checkpoint creation failed');
  });

  it('handles error message with missing fields gracefully', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    expect(() => {
      _testMessageHandler.handle({ type: 'error' });
    }).not.toThrow();

    expect(Alert.alert).toHaveBeenCalledWith('Server Error', 'An unexpected server error occurred');
  });

  // #9785 — a schema rejection carries the reason in `message` (newer daemon) or only
  // in `details` (older daemon); the shared parser makes both reach the alert.
  it('shows the reason of an INVALID_MESSAGE rejection, from message or from details', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();

    _testMessageHandler.handle({
      type: 'error',
      code: 'INVALID_MESSAGE',
      correlationId: 'c0ffee01',
      message: 'name: Too big: expected string to have <=200 characters',
      details: 'Too big: expected string to have <=200 characters',
    });
    expect(alertSpy).toHaveBeenLastCalledWith('Server Error', 'name: Too big: expected string to have <=200 characters');

    _testMessageHandler.handle({
      type: 'error',
      code: 'INVALID_MESSAGE',
      correlationId: 'c0ffee02',
      details: 'Too big: expected string to have <=200 characters',
    });
    expect(alertSpy).toHaveBeenLastCalledWith('Server Error', 'Too big: expected string to have <=200 characters');
  });

  // #5039 — PR #5037 added optional `usage` + `cost` to the server's error
  // envelope when the failed turn folded any parent + Task subagent rounds
  // before erroring out. The mobile Alert must append the pre-formatted
  // partial-cost sub-line to the body so the user sees what the failed turn
  // cost; the dashboard surfaces the same line under its error toast.
  describe('partial-cost sub-line (#5039)', () => {
    it('appends the partial-cost line to the Alert body when cost+usage present', () => {
      const alertSpy = Alert.alert as jest.Mock;
      alertSpy.mockClear();
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: createEmptySessionState() },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({
        type: 'error',
        requestId: null,
        code: 'STREAM_ERROR',
        message: 'stream failed',
        cost: 0.0875,
        usage: {
          input_tokens: 1234,
          output_tokens: 3400,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      });

      // Sub-line is appended on a blank line so the cost stands out from
      // the headline error message. Pre-formatted via the shared
      // `formatPartialCostLine` helper, so the mobile alert and the
      // dashboard toast sub-line stay byte-identical.
      expect(alertSpy).toHaveBeenCalledWith(
        'Server Error',
        'stream failed\n\nThis turn cost $0.087 (1.2K in · 3.4K out)',
      );
    });

    it('renders the cost-only line when usage is missing (subscription provider)', () => {
      const alertSpy = Alert.alert as jest.Mock;
      alertSpy.mockClear();
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: createEmptySessionState() },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({
        type: 'error',
        requestId: null,
        code: 'ABORT',
        message: 'cancelled',
        cost: 0.05,
      });
      expect(alertSpy).toHaveBeenCalledWith(
        'Server Error',
        'cancelled\n\nThis turn cost $0.050',
      );
    });

    it('does NOT append a sub-line when the wire shape has no partials (pre-#5037)', () => {
      // Pre-PR #5037 servers don't carry partials; the Alert body must
      // remain the bare error message — no trailing newlines, no
      // empty cost line.
      const alertSpy = Alert.alert as jest.Mock;
      alertSpy.mockClear();
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: createEmptySessionState() },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());

      _testMessageHandler.handle({
        type: 'error',
        requestId: null,
        code: 'STREAM_ERROR',
        message: 'no partials here',
      });
      expect(alertSpy).toHaveBeenCalledWith('Server Error', 'no partials here');
    });
  });
});

// Issue #2944: web_task_error with SESSION_TOKEN_MISMATCH + boundSessionName should
// surface the same "Device paired to one session" Alert UX as session_error.
describe('web_task_error SESSION_TOKEN_MISMATCH UX', () => {
  it('shows enriched Alert with boundSessionName and a Disconnect button', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      webTasks: [],
    } as any);
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'web_task_error',
      taskId: 'task-1',
      code: 'SESSION_TOKEN_MISMATCH',
      message: 'Not authorized: client is bound to a specific session',
      boundSessionId: 'sess-xyz',
      boundSessionName: 'AlphaSession',
    });

    expect(alertSpy).toHaveBeenCalled();
    const [title, body, buttons] = alertSpy.mock.calls[0];
    expect(String(title)).toBe('Device paired to one session');
    expect(String(body)).toContain('AlphaSession');
    expect(Array.isArray(buttons)).toBe(true);
    expect((buttons as { text: string }[]).some((b) => /disconnect/i.test(b.text))).toBe(true);
    // Alert path must NOT also append a system message to the chat
    const state = store.getState();
    const messages = state.sessionStates['s1']?.messages ?? [];
    expect(messages.some((m) => m.type === 'system')).toBe(false);
  });

  it('Disconnect button calls disconnect() and clearSavedConnection()', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const disconnect = jest.fn();
    const clearSavedConnection = jest.fn(() => Promise.resolve());
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      webTasks: [],
      disconnect,
      clearSavedConnection,
    } as any);
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'web_task_error',
      taskId: 'task-2',
      code: 'SESSION_TOKEN_MISMATCH',
      boundSessionId: 'sess-xyz',
      boundSessionName: 'AlphaSession',
    });

    const [, , buttons] = alertSpy.mock.calls[0];
    const disconnectBtn = (buttons as { text: string; onPress?: () => void }[]).find(
      (b) => /disconnect/i.test(b.text),
    );
    expect(disconnectBtn).toBeDefined();
    disconnectBtn!.onPress!();
    expect(disconnect).toHaveBeenCalled();
    expect(clearSavedConnection).toHaveBeenCalled();
  });

  it('falls back to system-message in chat when boundSessionName is absent', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      webTasks: [],
    } as any);
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'web_task_error',
      taskId: 'task-3',
      code: 'SESSION_TOKEN_MISMATCH',
      message: 'Not authorized: client is bound to a specific session',
      // no boundSessionName — old server
    });

    // No Alert for the mismatch — falls through to the chat system message
    expect(alertSpy).not.toHaveBeenCalled();
    const state = store.getState();
    const messages = state.sessionStates['s1']?.messages ?? [];
    expect(messages.some((m) => m.type === 'system')).toBe(true);
  });

  it('falls back to system-message for non-mismatch errors', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
      webTasks: [],
    } as any);
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'web_task_error',
      taskId: 'task-4',
      message: 'Task timed out',
    });

    expect(alertSpy).not.toHaveBeenCalled();
    const state = store.getState();
    const messages = state.sessionStates['s1']?.messages ?? [];
    expect(messages.some((m) => m.type === 'system')).toBe(true);
  });
});

// Issue #3026: when the server rejects set_permission_mode on a provider that
// doesn't support permission mode switching (Gemini, Codex), the app must
// match the rejection back to the originating request via requestId, revert
// the optimistic UI state, and surface a targeted message instead of the
// generic "Server Error" alert.
describe('set_permission_mode CAPABILITY_NOT_SUPPORTED rejection', () => {
  afterEach(() => {
    _testClearPendingPermissionModeRequests();
  });

  it('reverts optimistic mode and shows a targeted alert on CAPABILITY_NOT_SUPPORTED', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const session = { ...createEmptySessionState(), permissionMode: 'plan' };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: session },
      pendingPermissionConfirm: { mode: 'auto', warning: 'Are you sure?' } as any,
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Simulate the connection-store action: optimistically apply 'auto' and
    // register the pending request with the previous mode 'plan'.
    registerPendingPermissionModeRequest('perm-mode-req-1-1700000000000', {
      sessionId: 's1',
      previousMode: 'plan',
      requestedMode: 'auto',
    });
    store.setState((s) => ({
      sessionStates: {
        ...s.sessionStates,
        s1: { ...s.sessionStates.s1, permissionMode: 'auto' },
      },
    }));

    _testMessageHandler.handle({
      type: 'error',
      code: 'CAPABILITY_NOT_SUPPORTED',
      requestId: 'perm-mode-req-1-1700000000000',
      message: "The active provider 'gemini' does not support permission mode switching.",
    });

    expect(store.getState().sessionStates['s1'].permissionMode).toBe('plan');
    expect(store.getState().pendingPermissionConfirm).toBeNull();
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][0]).toBe('Permission Mode Unavailable');
    expect(alertSpy.mock.calls[0][1]).toContain('gemini');
  });

  it('falls back to generic Server Error alert for other error codes', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'error',
      code: 'INVALID_MODEL',
      requestId: 'unrelated-req',
      message: 'Invalid model',
    });

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][0]).toBe('Server Error');
  });

  it('reports a server error once: the alert, not a console.error LogBox toast (#8237)', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'error',
      code: 'MODEL_NOT_APPLIED',
      message: "Model change to 'haiku' was not applied",
    });

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('keeps console.error for server errors in release builds (__DEV__ false) (#8237)', () => {
    const g = globalThis as unknown as { __DEV__: boolean };
    const prevDev = g.__DEV__;
    g.__DEV__ = false;
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const store = createMockStore({
        activeSessionId: 's1',
        sessions: [{ sessionId: 's1', name: 'S1' } as any],
        sessionStates: { s1: createEmptySessionState() },
      });
      setStore(store as any);
      _testMessageHandler.setContext(createMockConnectionContext());
      _testMessageHandler.handle({ type: 'error', code: 'MODEL_NOT_APPLIED', message: 'x' });
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      g.__DEV__ = prevDev;
      errSpy.mockRestore();
    }
  });

  it('clears pending requests for a session when permission_mode_changed arrives', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    registerPendingPermissionModeRequest('perm-mode-req-2', {
      sessionId: 's1',
      previousMode: 'plan',
      requestedMode: 'auto',
    });

    _testMessageHandler.handle({
      type: 'permission_mode_changed',
      mode: 'auto',
      sessionId: 's1',
    });

    // After the broadcast lands, a subsequent unrelated error with the same
    // requestId must NOT revert the (now-confirmed) mode. Use a brand-new
    // alert to confirm the pending entry was cleared.
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    _testMessageHandler.handle({
      type: 'error',
      code: 'CAPABILITY_NOT_SUPPORTED',
      requestId: 'perm-mode-req-2',
      message: 'Stale rejection',
    });

    // Pending entry was cleared on permission_mode_changed, so this falls
    // through to the generic Server Error alert (no revert).
    expect(store.getState().sessionStates['s1'].permissionMode).toBe('auto');
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][0]).toBe('Server Error');
  });

  // Out-of-order rejection guard: when the user taps A → B → C in rapid
  // succession, the connection-store action drops superseded pending entries
  // before registering each new one. If the (already-cleared) earlier
  // rejection somehow still arrives, the message-handler's
  // requestedMode-match guard prevents it from clobbering the latest
  // optimistic state.
  it('does not revert when a stale rejection arrives after a newer optimistic mode is applied', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const session = { ...createEmptySessionState(), permissionMode: 'plan' };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: session },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Tap #1: plan → auto (request A in flight)
    registerPendingPermissionModeRequest('perm-mode-req-A', {
      sessionId: 's1',
      previousMode: 'plan',
      requestedMode: 'auto',
    });
    store.setState((s) => ({
      sessionStates: { ...s.sessionStates, s1: { ...s.sessionStates.s1, permissionMode: 'auto' } },
    }));

    // Tap #2 (simulating the connection-store action): supersedes A. The
    // latest optimistic mode is now 'acceptEdits'.
    _testClearPendingPermissionModeRequests();
    registerPendingPermissionModeRequest('perm-mode-req-B', {
      sessionId: 's1',
      previousMode: 'auto',
      requestedMode: 'acceptEdits',
    });
    store.setState((s) => ({
      sessionStates: { ...s.sessionStates, s1: { ...s.sessionStates.s1, permissionMode: 'acceptEdits' } },
    }));

    // Stale rejection for A arrives: pending map no longer has entry A
    // (cleared when B was registered) → falls through to generic alert,
    // does NOT revert state.
    _testMessageHandler.handle({
      type: 'error',
      code: 'CAPABILITY_NOT_SUPPORTED',
      requestId: 'perm-mode-req-A',
      message: 'Stale rejection for A',
    });
    expect(store.getState().sessionStates['s1'].permissionMode).toBe('acceptEdits');

    // Now reject B properly — current mode still matches B's requestedMode,
    // so the revert proceeds and restores 'auto' (the value before B).
    alertSpy.mockClear();
    _testMessageHandler.handle({
      type: 'error',
      code: 'CAPABILITY_NOT_SUPPORTED',
      requestId: 'perm-mode-req-B',
      message: "The active provider 'gemini' does not support permission mode switching.",
    });
    expect(store.getState().sessionStates['s1'].permissionMode).toBe('auto');
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][0]).toBe('Permission Mode Unavailable');
  });

  // Defense-in-depth: even if a stale pending entry survives (e.g. the
  // connection-store guard is bypassed in some future code path), the
  // message-handler's requestedMode-match check still prevents the stale
  // revert from firing.
  it('skips revert when current mode no longer matches the rejected requestedMode', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    const session = { ...createEmptySessionState(), permissionMode: 'acceptEdits' };
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: session },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Pending request is for 'auto' but the current mode has already moved
    // on to 'acceptEdits' (e.g. a later request landed first).
    registerPendingPermissionModeRequest('perm-mode-req-stale', {
      sessionId: 's1',
      previousMode: 'plan',
      requestedMode: 'auto',
    });

    _testMessageHandler.handle({
      type: 'error',
      code: 'CAPABILITY_NOT_SUPPORTED',
      requestId: 'perm-mode-req-stale',
      message: "The active provider 'gemini' does not support permission mode switching.",
    });

    // Mode stays at 'acceptEdits' (NOT reverted to 'plan') because the
    // current mode no longer matches the rejected request's requestedMode.
    expect(store.getState().sessionStates['s1'].permissionMode).toBe('acceptEdits');
    // Targeted alert still surfaces — user is informed the rejection
    // happened, even if no revert was needed.
    expect(alertSpy.mock.calls[0][0]).toBe('Permission Mode Unavailable');
  });
});

// #4492: switching tabs sends `switch_session`, which causes the server to
// dispatch history_replay_start → all past events → history_replay_end.
// Pre-fix, the mobile pre-handler logic at message-handler.ts ran the
// lastClientActivityAt bump (#3758) and inactivityWarning dismiss (#3899) for
// EVERY replayed event. Visible symptoms mirror the dashboard's #4466:
// "Working… last activity Ns ago" reset to 1s and the "Agent quiet for
// Nm Ns" chip disappeared. The fix gates the pre-handler bump on the same
// per-connection `_ctx.receivingHistoryReplay` flag used elsewhere in this
// handler — mobile's equivalent of the dashboard's module-level
// `_receivingHistoryReplay`.
describe('history replay must not reset activity timers (#4492)', () => {
  function seedSession(extra: Partial<ReturnType<typeof createEmptySessionState>> = {}) {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), ...extra } },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  afterEach(() => {
    resetReplayFlags();
  });

  it('does not bump lastClientActivityAt for replayed activity events', () => {
    const store = seedSession({ lastClientActivityAt: 100 });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });
    // tool_start is in ACTIVITY_EVENT_TYPES — pre-fix this bumped to Date.now().
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'tool-1',
      tool: 'Bash',
      toolUseId: 'tu-1',
      input: { command: 'ls' },
      sessionId: 's1',
    });
    // The pre-seeded "stale" 100ms timestamp must survive — replay is NOT
    // fresh activity. Without this guard, every tab switch resets the
    // "last activity Ns ago" pill to "1s ago" no matter how long the
    // session has actually been idle.
    const ss = store.getState().sessionStates.s1;
    expect(ss.lastClientActivityAt).toBe(100);
  });

  it('does not dismiss inactivityWarning for replayed activity events', () => {
    // "Agent quiet for 46m 32s · Status update?" chip is mid-display when
    // the user switches back to this session. Pre-fix, the first replayed
    // tool_start / message / result wiped it (the activity-bump path also
    // clears inactivityWarning). User loses the chip with no chance to act.
    const warning = { idleMs: 2_792_000, prefab: 'Status update?', receivedAt: 200 };
    const store = seedSession({ inactivityWarning: warning } as any);
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });
    _testMessageHandler.handle({
      type: 'result', sessionId: 's1', usage: {}, cost: 0, duration: 0,
    });
    const ss = store.getState().sessionStates.s1;
    expect(ss.inactivityWarning).toEqual(warning);
  });

  it('live activity AFTER history_replay_end still bumps lastClientActivityAt', () => {
    // Regression guard: the replay flag is cleared on history_replay_end,
    // so the next genuine live event must resume bumping the timestamp —
    // otherwise the gate would freeze activity tracking forever after the
    // first replay.
    const store = seedSession({ lastClientActivityAt: 100 });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1' });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    // Live activity event after replay closes — must bump.
    _testMessageHandler.handle({
      type: 'tool_start', messageId: 't', tool: 'Bash', toolUseId: 'tu-2', sessionId: 's1',
    });
    const ss = store.getState().sessionStates.s1;
    expect(ss.lastClientActivityAt).toBeGreaterThan(100);
  });
});

// #4512 — the replay flag must be scoped per-session (mirror of dashboard
// #4493). Pre-fix it was a per-connection boolean (`_ctx.receivingHistoryReplay`):
// once `history_replay_start` fired for session A, every interleaved live event
// from session B was treated as replay and dropped its activity bump. The
// server's `replayHistory()` chunks over `setImmediate`, so live broadcasts
// from other sessions land between chunks of A's replay.
describe('replay flag is per-session (#4512)', () => {
  function seedTwoSessions(
    sA: Partial<ReturnType<typeof createEmptySessionState>> = {},
    sB: Partial<ReturnType<typeof createEmptySessionState>> = {},
  ) {
    const store = createMockStore({
      activeSessionId: 'sA',
      sessions: [
        { sessionId: 'sA', name: 'A' } as any,
        { sessionId: 'sB', name: 'B' } as any,
      ],
      sessionStates: {
        sA: { ...createEmptySessionState(), ...sA },
        sB: { ...createEmptySessionState(), ...sB },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  afterEach(() => {
    resetReplayFlags();
  });

  it('live tool_start for session B bumps B during session A replay', () => {
    // Session A is mid-replay; an interleaved live tool_start for B must
    // still bump B.lastClientActivityAt. Pre-fix the per-connection flag was
    // true (for A) so B's bump was suppressed.
    const store = seedTwoSessions({ lastClientActivityAt: 100 }, { lastClientActivityAt: 100 });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'sA' });
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'tool-b-1',
      tool: 'Bash',
      toolUseId: 'tu-b-1',
      input: { command: 'echo hi' },
      sessionId: 'sB',
    });
    const ssB = store.getState().sessionStates.sB;
    expect(ssB.lastClientActivityAt).toBeGreaterThan(100);
  });

  it('history_replay_end for A clears only A from the replaying set', () => {
    // With two sessions concurrently replaying, ending one must not
    // un-gate the other — B's replayed tool_start must still NOT bump.
    const store = seedTwoSessions({ lastClientActivityAt: 100 }, { lastClientActivityAt: 100 });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'sA' });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'sB' });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 'sA' });
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'tool-b-1',
      tool: 'Bash',
      toolUseId: 'tu-b-1',
      input: { command: 'sleep' },
      sessionId: 'sB',
    });
    const ssB = store.getState().sessionStates.sB;
    expect(ssB.lastClientActivityAt).toBe(100);
  });

  it('auth_ok clears all session-replay flags (reconnect scenario)', () => {
    // After a reconnect, fresh auth means clean slate — any stale entries
    // in the replaying set must be wiped so future live events aren't
    // wrongly gated against a session that no longer thinks it's replaying.
    const store = seedTwoSessions({ lastClientActivityAt: 100 }, { lastClientActivityAt: 100 });
    // Reconnect context preserves session state through auth_ok.
    _testMessageHandler.setContext(createMockConnectionContext({ isReconnect: true }));
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'sA' });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'sB' });
    // Reconnect: auth_ok must drop both entries.
    _testMessageHandler.handle({
      type: 'auth_ok',
      sessionToken: 'tok',
      clientId: 'client-1',
      connectedClients: [],
    });
    // A subsequent live tool_start for either session must bump.
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'tool-a-1',
      tool: 'Bash',
      toolUseId: 'tu-a-1',
      input: { command: 'ls' },
      sessionId: 'sA',
    });
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: 'tool-b-1',
      tool: 'Bash',
      toolUseId: 'tu-b-1',
      input: { command: 'ls' },
      sessionId: 'sB',
    });
    const stateAfter = store.getState();
    expect(stateAfter.sessionStates.sA.lastClientActivityAt).toBeGreaterThan(100);
    expect(stateAfter.sessionStates.sB.lastClientActivityAt).toBeGreaterThan(100);
  });

  it('tool_start dedup gate uses target session flag, not any session flag', () => {
    // Per-session dedup gate. Pre-fix: a single per-connection boolean meant
    // that whenever ANY session was replaying, every interleaved tool_start
    // (regardless of which session it belongs to) was treated as replay.
    // Symptom: session B's pre-existing cached tool_use message at the same
    // id would cause B's live tool_start to be dropped — even though B is
    // not the one replaying.
    const sharedToolId = 'tool-shared-id';
    const store = createMockStore({
      activeSessionId: 'sA',
      sessions: [
        { sessionId: 'sA', name: 'A' } as any,
        { sessionId: 'sB', name: 'B' } as any,
      ],
      sessionStates: {
        sA: createEmptySessionState(),
        sB: {
          ...createEmptySessionState(),
          // B already has a cached tool message at this id. A live duplicate
          // tool_start arriving for B would normally append (no replay), but
          // with a per-connection boolean it gets wrongly dedup-suppressed
          // while A is replaying.
          messages: [
            { id: sharedToolId, type: 'tool_use', content: 'cached', tool: 'Bash', timestamp: 1 } as any,
          ],
        },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    // Session A starts replay. Session B is NOT replaying.
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'sA' });

    // Live tool_start for B at the cached id — B is NOT replaying, so the
    // dedup gate must not fire and the new message must be appended.
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: sharedToolId,
      tool: 'Bash',
      toolUseId: 'tu-b-live',
      input: { command: 'live' },
      sessionId: 'sB',
    });
    const msgsB = store.getState().sessionStates.sB.messages;
    expect(msgsB.length).toBeGreaterThanOrEqual(2);

    // And a replayed tool_start for A still dedups against A's cache (sanity:
    // the per-session gate must still suppress replay duplicates).
    // Pre-seed an A message at a new id and replay it.
    const aId = 'tool-a-cached';
    store.getState().sessionStates.sA.messages.push(
      { id: aId, type: 'tool_use', content: 'cached', tool: 'Bash', timestamp: 1 } as any,
    );
    const lenBefore = store.getState().sessionStates.sA.messages.length;
    _testMessageHandler.handle({
      type: 'tool_start',
      messageId: aId,
      tool: 'Bash',
      toolUseId: 'tu-a-replay',
      input: { command: 'replay' },
      sessionId: 'sA',
    });
    const lenAfter = store.getState().sessionStates.sA.messages.length;
    expect(lenAfter).toBe(lenBefore);
  });
});

// ---------------------------------------------------------------------------
// #7497 — every replay-state reader derives from the ONE refcount
// ---------------------------------------------------------------------------
//
// #7494 moved the two DEDUP gates (`message`, `tool_start`) off
// `_ctx.replayingSessions` and onto `getReplayWindowDepth`; the Set's OTHER
// readers kept membership. Two maps answering "is this session replaying"
// disagree in two places, and both are ordinary wire shapes:
//
//   1. `start start end end`. `subscribe_sessions` and `switch_session` both
//      call `replayHistory(..., { forceFull: true })`, and `replayHistory`
//      chunks over `setImmediate`, so two replays of ONE session overlap (the
//      refcount's doc comment in store-core/replay-reconcile.ts derives this
//      from the server paths). The FIRST end deletes the Set entry, so every
//      reader below treated replay #2's remaining tail as LIVE traffic —
//      replay #2 being a forceFull from offset 0, i.e. entirely history.
//   2. `dropReplaySessionState` (the `session_list` prune and
//      `session_timeout`) clears the refcount and cannot reach a
//      connection-local Set, so the Set is left standing for an id whose
//      window is gone. Only a matching `history_replay_end` or a full reset
//      ever deletes it, and neither is coming — the session was pruned.
//
// Interleave cases assert the FIX (a replayed frame is gated out); prune cases
// assert the stale-true Set no longer gates a session that is not replaying.
// Every one of them fails with the reader on Set membership.
describe('replay-state readers derive from the refcount (#7497)', () => {
  beforeEach(() => {
    clearDeltaBuffers();
    clearPermissionSplits();
    resetReplayFlags();
    resetReplayReconcile({ clearCursors: true });
  });

  afterEach(() => {
    resetReplayFlags();
    resetReplayReconcile({ clearCursors: true });
  });

  const WARNING = { idleMs: 2_792_000, prefab: 'Status update?', receivedAt: 200 };

  function seed(extra: Record<string, unknown> = {}) {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), ...extra } },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    return store;
  }

  const activityEvent = (id: string) => ({
    type: 'tool_start',
    messageId: id,
    tool: 'Bash',
    toolUseId: id,
    input: { command: 'ls' },
    sessionId: 's1',
  });

  /**
   * Drive the overlap and stop INSIDE replay #2's tail: two forceFull starts,
   * replay #1's end. Everything delivered after this is still replayed
   * history, and the Set — deleted by that first end — says otherwise.
   */
  function enterReplayTwoTail() {
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    // A precondition, not decoration: at depth 0 every assertion below would
    // pass for the wrong reason — there would be nothing left to gate.
    expect(getReplayWindowDepth('s1')).toBe(1);
  }

  // --- reader 1: the #3758/#4512 dispatch-level activity bump ---------------

  it('activity bump: a replayed activity event in replay #2 tail does not bump', () => {
    const store = seed({ lastClientActivityAt: 100, inactivityWarning: WARNING });
    enterReplayTwoTail();
    _testMessageHandler.handle(activityEvent('tool-1'));
    // #4466/#4492's symptom in the interleave its gate did not cover:
    // "Working… last activity Ns ago" resets and the "Agent quiet for 46m"
    // chip is dismissed without the user ever seeing it.
    const ss = store.getState().sessionStates.s1;
    expect(ss.lastClientActivityAt).toBe(100);
    expect(ss.inactivityWarning).toEqual(WARNING);
  });

  it('activity bump: resumes once the LAST replay window closes', () => {
    const store = seed({ lastClientActivityAt: 100, inactivityWarning: WARNING });
    enterReplayTwoTail();
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    expect(getReplayWindowDepth('s1')).toBe(0);
    _testMessageHandler.handle(activityEvent('tool-2'));
    const ss = store.getState().sessionStates.s1;
    expect(ss.lastClientActivityAt).toBeGreaterThan(100);
    expect(ss.inactivityWarning).toBeNull();
  });

  // --- reader 2: the #6627 result queue reconcile ---------------------------

  it('queue reconcile: a replayed result in replay #2 tail does not trim the queue', () => {
    const store = seed({
      queuedMessages: [
        { clientMessageId: 'c1', text: 'one', queuedAt: 1, status: 'confirmed' },
        { clientMessageId: 'c2', text: 'two', queuedAt: 2, status: 'confirmed' },
      ],
    });
    enterReplayTwoTail();
    // A replayed result carries the queueLength from whenever that turn
    // originally completed — stale by definition, and it must not trim what
    // the user has queued since.
    _testMessageHandler.handle({
      type: 'result', sessionId: 's1', usage: {}, cost: 0, duration: 0, queueLength: 0,
    });
    expect(store.getState().sessionStates.s1.queuedMessages).toHaveLength(2);
  });

  it('queue reconcile: resumes once the LAST replay window closes', () => {
    const store = seed({
      queuedMessages: [
        { clientMessageId: 'c1', text: 'one', queuedAt: 1, status: 'confirmed' },
        { clientMessageId: 'c2', text: 'two', queuedAt: 2, status: 'confirmed' },
      ],
    });
    enterReplayTwoTail();
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
    _testMessageHandler.handle({
      type: 'result', sessionId: 's1', usage: {}, cost: 0, duration: 0, queueLength: 0,
    });
    expect(store.getState().sessionStates.s1.queuedMessages).toHaveLength(0);
  });

  // --- reader 3: the #4889 continuation split, in store-core ----------------

  describe('#4889 continuation split', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('does not split a post-tool delta delivered in replay #2 tail', () => {
      const store = seed({ messages: [] });
      enterReplayTwoTail();
      // Replayed history is reassembled server-side: one delta carries the
      // whole post-tool tail against the original messageId. Splitting it
      // again invents a continuation bubble that never existed in the turn.
      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta', messageId: 'resp-1', sessionId: 's1', delta: 'First sentence.',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start', messageId: 'toolu_a', sessionId: 's1',
        tool: 'Bash', toolUseId: 'toolu_a', input: { command: 'ls' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta', messageId: 'resp-1', sessionId: 's1', delta: 'Second sentence.',
      });
      jest.runAllTimers();

      const responses = store.getState().sessionStates.s1.messages.filter(
        (m: any) => m.type === 'response',
      );
      expect(responses).toHaveLength(1);
      expect((responses[0] as any).content).toBe('First sentence.Second sentence.');
    });

    it('still splits a LIVE post-tool delta once the last window closes', () => {
      const store = seed({ messages: [] });
      enterReplayTwoTail();
      _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 's1' });
      _testMessageHandler.handle({ type: 'stream_start', messageId: 'resp-1', sessionId: 's1' });
      _testMessageHandler.handle({
        type: 'stream_delta', messageId: 'resp-1', sessionId: 's1', delta: 'First sentence.',
      });
      jest.runAllTimers();
      _testMessageHandler.handle({
        type: 'tool_start', messageId: 'toolu_a', sessionId: 's1',
        tool: 'Bash', toolUseId: 'toolu_a', input: { command: 'ls' },
      });
      _testMessageHandler.handle({
        type: 'stream_delta', messageId: 'resp-1', sessionId: 's1', delta: 'Second sentence.',
      });
      jest.runAllTimers();

      const responses = store.getState().sessionStates.s1.messages.filter(
        (m: any) => m.type === 'response',
      );
      expect(responses).toHaveLength(2);
    });
  });

  // #7497 — `resetAllHandlerState` used to reset the replay flags for free:
  // `replayingSessions` was a field on the MessageHandlerContext it replaces
  // wholesale. The flag is module state in store-core now, so that reset has to
  // be explicit — without it this HEAVIER reset would clear strictly less than
  // `resetReplayFlags` does, which is the half-a-reset shape #7477 called out.
  it('resetAllHandlerState closes any open replay window', () => {
    seed({ messages: [] });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    expect(getReplayWindowDepth('s1')).toBe(1);

    resetAllHandlerState();

    expect(getReplayWindowDepth('s1')).toBe(0);
  });

  // --- the prune divergence: refcount cleared, Set left standing ------------

  it('a session_list prune leaves no reader treating s1 as replaying', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [
        { sessionId: 's1', name: 'S1' } as any,
        { sessionId: 's2', name: 'S2' } as any,
      ],
      sessionStates: {
        s1: { ...createEmptySessionState(), lastClientActivityAt: 100, inactivityWarning: WARNING },
        s2: createEmptySessionState(),
      },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    expect(getReplayWindowDepth('s1')).toBe(1);

    // s1 drops out of the authoritative list. The store drops its state and
    // calls `dropReplaySessionState`, which clears the refcount — and cannot
    // touch a connection-local Set.
    _testMessageHandler.handle({ type: 'session_list', sessions: [{ sessionId: 's2', name: 'S2' }] });
    expect(store.getState().sessionStates).not.toHaveProperty('s1');
    expect(getReplayWindowDepth('s1')).toBe(0);

    // s1 comes back with fresh state and no replay in flight. Module replay
    // state is deliberately NOT reset in between — a stale entry surviving the
    // prune is exactly what is under test, and the Set holds one because the
    // `history_replay_end` that would have deleted it is never coming.
    const revived = seed({ lastClientActivityAt: 100, inactivityWarning: WARNING });
    _testMessageHandler.handle(activityEvent('tool-9'));
    const ss = revived.getState().sessionStates.s1;
    expect(ss.lastClientActivityAt).toBeGreaterThan(100);
    expect(ss.inactivityWarning).toBeNull();
  });

  it('a session_timeout leaves no reader treating s1 as replaying', () => {
    seed({ lastClientActivityAt: 100, inactivityWarning: WARNING });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 's1', fullHistory: true });
    expect(getReplayWindowDepth('s1')).toBe(1);

    _testMessageHandler.handle({
      type: 'session_timeout', sessionId: 's1', name: 'S1', idleMs: 600000,
    });
    expect(getReplayWindowDepth('s1')).toBe(0);

    const revived = seed({ lastClientActivityAt: 100, inactivityWarning: WARNING });
    _testMessageHandler.handle(activityEvent('tool-8'));
    const ss = revived.getState().sessionStates.s1;
    expect(ss.lastClientActivityAt).toBeGreaterThan(100);
    expect(ss.inactivityWarning).toBeNull();
  });
});

// #3141: scoped routing for session-tagged server_error messages on the app
// (dashboard parity).
describe('server_error session-scoped routing (#3141)', () => {
  it('routes to the session named on the message when present', () => {
    const store = createMockStore({
      activeSessionId: 'sActive',
      sessions: [
        { sessionId: 'sActive', name: 'Active' } as any,
        { sessionId: 'sScoped', name: 'Scoped' } as any,
      ],
      sessionStates: {
        sActive: createEmptySessionState(),
        sScoped: createEmptySessionState(),
      },
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'server_error',
      sessionId: 'sScoped',
      message: 'something broke',
      recoverable: true,
    });

    const scopedMsgs = store.getState().sessionStates['sScoped'].messages;
    const activeMsgs = store.getState().sessionStates['sActive'].messages;
    expect(scopedMsgs.length).toBe(1);
    expect(scopedMsgs[0].content).toContain('something broke');
    // Active session must not receive the scoped error.
    expect(activeMsgs.length).toBe(0);
  });

  it('falls back to the active session when message has no sessionId', () => {
    const store = createMockStore({
      activeSessionId: 'sActive',
      sessions: [{ sessionId: 'sActive', name: 'Active' } as any],
      sessionStates: { sActive: createEmptySessionState() },
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'server_error',
      message: 'global oops',
      recoverable: true,
    });

    const activeMsgs = store.getState().sessionStates['sActive'].messages;
    expect(activeMsgs.length).toBe(1);
    expect(activeMsgs[0].content).toContain('global oops');
  });

  it('still records the error via serverErrors when no session is available (#3141 fallback)', () => {
    // App's ConnectionState has no top-level `messages` array (unlike the
    // dashboard). Without a session, the error is surfaced via the
    // serverErrors array + notification store, no further fallback needed.
    const store = createMockStore({
      activeSessionId: null,
      sessions: [],
      sessionStates: {},
      serverErrors: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'server_error',
      message: 'pre-session oops',
      recoverable: true,
    });

    const errs = store.getState().serverErrors;
    expect(errs.length).toBe(1);
    expect(errs[0].message).toContain('pre-session oops');
  });
});

// #4764 — mobile dispatch for the chroxy multi-question intervention event.
// Mirrors the dashboard's #4758 handler: append to `interventions`, dedup by
// toolUseId, push a one-time system ChatMessage on the very first intervention
// per session so the chat surface narrates what just happened.
describe('multi_question_intervention handler (#4764)', () => {
  it('appends to interventions for the targeted session', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'multi_question_intervention',
      sessionId: 's1',
      toolUseId: 'toolu_a',
      questionCount: 3,
      reason: 'multi_question',
      timestamp: 1_700_000_000_000,
    });

    const ss = store.getState().sessionStates.s1;
    expect(ss.interventions).toHaveLength(1);
    expect(ss.interventions[0]).toEqual({
      kind: 'multi_question',
      toolUseId: 'toolu_a',
      count: 3,
      timestamp: 1_700_000_000_000,
    });
  });

  it('pushes a one-time system ChatMessage on the first intervention only', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'multi_question_intervention',
      sessionId: 's1',
      toolUseId: 'toolu_a',
      questionCount: 3,
      reason: 'multi_question',
      timestamp: 1,
    });
    _testMessageHandler.handle({
      type: 'multi_question_intervention',
      sessionId: 's1',
      toolUseId: 'toolu_b',
      questionCount: 4,
      reason: 'multi_question',
      timestamp: 2,
    });

    const ss = store.getState().sessionStates.s1;
    expect(ss.interventions).toHaveLength(2);
    const systemMsgs = ss.messages.filter((m) => m.type === 'system');
    expect(systemMsgs).toHaveLength(1);
    expect(systemMsgs[0].content).toContain('chroxy intercepted');
  });

  it('dedups by toolUseId — stuck-model re-emit must not double-count', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    const payload = {
      type: 'multi_question_intervention' as const,
      sessionId: 's1',
      toolUseId: 'toolu_dup',
      questionCount: 3,
      reason: 'multi_question' as const,
      timestamp: 1,
    };
    _testMessageHandler.handle(payload);
    _testMessageHandler.handle(payload);

    const ss = store.getState().sessionStates.s1;
    expect(ss.interventions).toHaveLength(1);
    // System message must still fire exactly once across the duplicate.
    expect(ss.messages.filter((m) => m.type === 'system')).toHaveLength(1);
  });

  it('drops malformed payloads (missing toolUseId or questionCount)', () => {
    const store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: createEmptySessionState() },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'multi_question_intervention',
      sessionId: 's1',
      // toolUseId omitted
      questionCount: 3,
      reason: 'multi_question',
    } as any);
    _testMessageHandler.handle({
      type: 'multi_question_intervention',
      sessionId: 's1',
      toolUseId: 'toolu_x',
      // questionCount omitted
      reason: 'multi_question',
    } as any);

    const ss = store.getState().sessionStates.s1;
    expect(ss.interventions).toHaveLength(0);
    expect(ss.messages.filter((m) => m.type === 'system')).toHaveLength(0);
  });

  it('routes to the session named on the message when not active', () => {
    const store = createMockStore({
      activeSessionId: 'sA',
      sessions: [
        { sessionId: 'sA', name: 'A' } as any,
        { sessionId: 'sB', name: 'B' } as any,
      ],
      sessionStates: {
        sA: createEmptySessionState(),
        sB: createEmptySessionState(),
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'multi_question_intervention',
      sessionId: 'sB',
      toolUseId: 'toolu_b',
      questionCount: 3,
      reason: 'multi_question',
      timestamp: 1,
    });

    const sA = store.getState().sessionStates.sA;
    const sB = store.getState().sessionStates.sB;
    expect(sA.interventions).toHaveLength(0);
    expect(sB.interventions).toHaveLength(1);
    expect(sB.interventions[0].toolUseId).toBe('toolu_b');
  });
});

// #5555 (auth_bootstrap) — the server folds the permission-mode enum into
// auth_ok and, when it advertises capabilities.authBootstrap, pushes an
// auth_bootstrap burst with the provider/slash/agent lists. The client then
// SKIPS the 3 connect-time list requests; against an old server (no flag) it
// requests them as before. The list_* refresh paths stay live.
describe('auth_bootstrap (#5555)', () => {
  afterEach(() => {
    // auth_ok starts a real heartbeat; dispose it before the next mock context.
    resetAllHandlerState();
    _testResetStore();
  });

  function sentTypes(ctx: ConnectionContext) {
    return (ctx.socket.send as jest.Mock).mock.calls.map((c) => JSON.parse(c[0]).type);
  }

  it('skips the 3 connect-time list requests when capabilities.authBootstrap is set', () => {
    const store = createMockStore({ sessionStates: {} });
    setStore(store as any);
    const ctx = createMockConnectionContext();
    _testMessageHandler.setContext(ctx);

    _testMessageHandler.handle({
      type: 'auth_ok',
      clientId: 'client-1',
      connectedClients: [],
      capabilities: { authBootstrap: true },
    });

    const types = sentTypes(ctx);
    expect(types).not.toContain('list_providers');
    expect(types).not.toContain('list_slash_commands');
    expect(types).not.toContain('list_agents');
  });

  it('requests the 3 lists when authBootstrap is absent (old server)', () => {
    const store = createMockStore({ sessionStates: {} });
    setStore(store as any);
    const ctx = createMockConnectionContext();
    _testMessageHandler.setContext(ctx);

    _testMessageHandler.handle({
      type: 'auth_ok',
      clientId: 'client-1',
      connectedClients: [],
    });

    const types = sentTypes(ctx);
    expect(types).toContain('list_providers');
    expect(types).toContain('list_slash_commands');
    expect(types).toContain('list_agents');
  });

  it('folds availablePermissionModes from auth_ok into the store', () => {
    const store = createMockStore({ sessionStates: {} });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'auth_ok',
      clientId: 'client-1',
      connectedClients: [],
      availablePermissionModes: [{ id: 'approve', label: 'Approve' }],
    });

    // #8224: filed under the provider the roster describes — untagged here, as an
    // older server sends it, so it lands in the untagged bucket.
    expect(selectPermissionModesForProvider(store.getState().permissionModesByProvider, null)).toEqual([
      { id: 'approve', label: 'Approve' },
    ]);
  });

  it('applies a subsequent auth_bootstrap burst to the provider/slash/agent stores', () => {
    const store = createMockStore({ sessionStates: {}, activeSessionId: null });
    setStore(store as any);
    const ctx = createMockConnectionContext();
    _testMessageHandler.setContext(ctx);

    _testMessageHandler.handle({
      type: 'auth_ok',
      clientId: 'client-1',
      connectedClients: [],
      capabilities: { authBootstrap: true },
    });
    _testMessageHandler.handle({
      type: 'auth_bootstrap',
      providers: [{ name: 'anthropic' }],
      slashCommands: [{ name: 'clear', source: 'builtin' }],
      agents: [{ name: 'reviewer', source: 'project' }],
    });

    expect(store.getState().availableProviders).toEqual([{ name: 'anthropic' }]);
    expect(store.getState().slashCommands).toEqual([{ name: 'clear', source: 'builtin' }]);
    expect(store.getState().customAgents).toEqual([{ name: 'reviewer', source: 'project' }]);
  });

  it('#5555 (sub-item 7): an auth_bootstrap burst with tunnelUrl re-learns the rotated URL', () => {
    const store = createMockStore({ sessionStates: {}, activeSessionId: null });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    useConnectionLifecycleStore.getState().setSavedConnection({
      url: 'wss://old.trycloudflare.com',
      token: 'tok',
      tunnelUrl: 'wss://old.trycloudflare.com',
    });

    _testMessageHandler.handle({
      type: 'auth_bootstrap',
      providers: [],
      slashCommands: [],
      agents: [],
      tunnelUrl: 'wss://new.trycloudflare.com',
    });

    expect(useConnectionLifecycleStore.getState().savedConnection?.tunnelUrl).toBe(
      'wss://new.trycloudflare.com',
    );
  });
});

// #5555 (sub-item 7) — live tunnel-url rotation push.
describe('tunnel_url_changed (#5555 sub-item 7)', () => {
  afterEach(() => {
    useConnectionLifecycleStore.getState().reset();
    useConnectionLifecycleStore.getState().setSavedConnection(null);
  });

  it('repoints the persisted tunnelUrl when the push arrives', () => {
    const store = createMockStore({ sessionStates: {} });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    useConnectionLifecycleStore.getState().setSavedConnection({
      url: 'wss://old.trycloudflare.com',
      token: 'tok',
      tunnelUrl: 'wss://old.trycloudflare.com',
    });

    _testMessageHandler.handle({
      type: 'tunnel_url_changed',
      url: 'wss://new.trycloudflare.com',
      previousUrl: 'wss://old.trycloudflare.com',
    });

    expect(useConnectionLifecycleStore.getState().savedConnection?.tunnelUrl).toBe(
      'wss://new.trycloudflare.com',
    );
  });

  it('ignores a malformed push (no url) without throwing', () => {
    const store = createMockStore({ sessionStates: {} });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    useConnectionLifecycleStore.getState().setSavedConnection({
      url: 'wss://old.trycloudflare.com',
      token: 'tok',
      tunnelUrl: 'wss://old.trycloudflare.com',
    });

    expect(() => _testMessageHandler.handle({ type: 'tunnel_url_changed' })).not.toThrow();
    expect(useConnectionLifecycleStore.getState().savedConnection?.tunnelUrl).toBe(
      'wss://old.trycloudflare.com',
    );
  });
});

// #5657: sendIfOpen must not throw when the store hasn't been wired yet.
// file-operations.ts imports sendIfOpen directly, so it can be called before
// setStore() runs (e.g. during module initialisation or early mount).
describe('sendIfOpen — uninitialized store guard (#5657)', () => {
  afterEach(() => {
    // Restore module-level _store reference so later tests aren't affected.
    _testResetStore();
  });

  it('returns false and does NOT throw before setStore() is called', () => {
    _testResetStore(); // ensure clean slate
    let result: boolean | undefined;
    expect(() => {
      result = sendIfOpen({ type: 'ping' });
    }).not.toThrow();
    expect(result).toBe(false);
  });

  it('returns false when store is set but socket is null', () => {
    const store = createMockStore({ socket: null });
    setStore(store as any);
    expect(sendIfOpen({ type: 'ping' })).toBe(false);
  });

  it('returns false when store is set but socket is not OPEN (CONNECTING)', () => {
    const store = createMockStore({ socket: { readyState: WebSocket.CONNECTING, send: jest.fn() } as any });
    setStore(store as any);
    expect(sendIfOpen({ type: 'ping' })).toBe(false);
  });

  it('returns true and calls wsSend when store is set and socket is OPEN', () => {
    const sendMock = jest.fn();
    const store = createMockStore({ socket: { readyState: WebSocket.OPEN, send: sendMock } as any });
    setStore(store as any);
    const result = sendIfOpen({ type: 'ping' });
    expect(result).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });
});

// Issue #7696: the factory's `silent` default is a BRANCH SELECTOR, and nothing
// pinned it.
//
// `message-handler.ts` reads `ctx.silent` at three sites — the identity-refusal
// path, `auth_fail` and `pair_fail` — where it gates whether `Alert.alert(...)`
// fires at all. Measured before these rows existed: flipping the factory default
// from `false` to `true` left **all 2446 tests across 185 suites passing**, exit
// 0. Every call site that takes the default would have moved onto the other
// branch, silently.
//
// It was filed rather than folded into #7525 because it was INERT: none of the
// then-257 call sites exercised those three message types, so the flip changed
// no verdict. These rows are what make it non-inert — they take the default
// deliberately, which is the whole point, so passing an explicit `silent: false`
// here would restore the gap while looking like coverage.
//
// The contrast, measured at the same time: `isReconnect: false` is ALSO a branch
// selector and IS pinned — flipping it reds 3 cases. So the factory is not
// uniformly unpinned; `silent` was the outstanding one.
describe('#7696 — the factory DEFAULT silent gates the failure alerts', () => {
  it('auth_fail alerts when silent takes its default', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    setStore(createMockStore({}) as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'auth_fail', reason: 'bad token' });

    expect(alertSpy).toHaveBeenCalled();
    expect(String(alertSpy.mock.calls[0][0])).toBe('Auth Failed');
  });

  it('pair_fail alerts when silent takes its default', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    setStore(createMockStore({}) as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({ type: 'pair_fail', reason: 'pairing_failed' });

    expect(alertSpy).toHaveBeenCalled();
    expect(String(alertSpy.mock.calls[0][0])).toBe('Pairing Failed');
  });

  // The OTHER direction, and it is not decoration: without it both rows above
  // pass for a handler that alerts unconditionally — i.e. with the `!ctx.silent`
  // guard deleted outright. An assertion that something fires needs the case
  // where it must not.
  it('auth_fail does NOT alert when silent is explicitly true', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    setStore(createMockStore({}) as any);
    _testMessageHandler.setContext(createMockConnectionContext({ silent: true }));

    _testMessageHandler.handle({ type: 'auth_fail', reason: 'bad token' });

    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('pair_fail does NOT alert when silent is explicitly true', () => {
    const alertSpy = Alert.alert as jest.Mock;
    alertSpy.mockClear();
    setStore(createMockStore({}) as any);
    _testMessageHandler.setContext(createMockConnectionContext({ silent: true }));

    _testMessageHandler.handle({ type: 'pair_fail', reason: 'pairing_failed' });

    expect(alertSpy).not.toHaveBeenCalled();
  });
});

// #9159 — every pre-auth teardown that drops the socket also drops the server's
// advertised default provider, so an older daemon never inherits a previous
// connection's advertisement. provider_list normally arrives only after auth_ok,
// so the field is already null on these paths in practice; seeding it models a
// future message-ordering change. The identity-refusal teardown
// (applyIdentityRefusal) has no row: reaching it needs a signed key_exchange_ok
// against a pinned identity, which this harness cannot mint cheaply.
describe('#9159 — pre-auth teardowns clear serverDefaultProvider', () => {
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>, boolean]> = [
    ['auth_fail', { type: 'auth_fail', reason: 'bad token' }, {}, false],
    ['pair_fail', { type: 'pair_fail', reason: 'pairing_failed' }, {}, false],
    ['key_exchange_ok with an invalid publicKey', { type: 'key_exchange_ok' }, {}, true],
    ['auth_ok from a server too old to confirm pairing', { type: 'auth_ok', serverMode: 'cli' }, { isPairing: true }, false],
  ];
  it.each(cases)('%s', (_name, frame, ctxOverrides, needsKeyPair) => {
    const store = createMockStore({ socket: {} as any, serverDefaultProvider: 'codex' } as any);
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext({ silent: true, ...ctxOverrides }));
    if (needsKeyPair) prepareEagerKeyExchange();
    try {
      _testMessageHandler.handle(frame);
    } finally {
      if (needsKeyPair) setPendingKeyPair(null);
    }
    expect(store.getState().socket).toBeNull();
    expect(store.getState().serverDefaultProvider).toBeNull();
  });
});

// #6808 — a session-creating restore ('both' / 'conversation') opens a NEW session
// and re-homes onto it. The user must be told what the restore actually did:
// filesOnly:false = the conversation was branched; filesOnly:true = it was not.
// The notice has to land AFTER the new session's full-history replay (which
// drops anything that was in the transcript before history_replay_start).
describe('checkpoint_restored (session-creating) post-restore notice (#6808)', () => {
  /** Drive the full wire sequence the server produces for a restore. */
  function restoreAndSwitch(restored: Record<string, unknown>, newSid: string, opts: { replay?: boolean } = {}) {
    const replay = opts.replay ?? true;
    const switchSession = jest.fn();
    const store = createMockStore({
      activeSessionId: 'orig',
      sessions: [{ sessionId: 'orig', name: 'Orig' } as any],
      sessionStates: { orig: createEmptySessionState() },
      checkpoints: [
        { id: 'cp-1', name: 'Before refactor', description: '', messageCount: 3, createdAt: 1, hasGitSnapshot: true },
      ],
      fetchSlashCommands: jest.fn(),
      fetchCustomAgents: jest.fn(),
      switchSession,
    } as any);
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());

    _testMessageHandler.handle({
      type: 'checkpoint_restored',
      checkpointId: 'cp-1',
      newSessionId: newSid,
      name: 'Rewind: Before refactor',
      ...restored,
    });
    expect(switchSession).toHaveBeenCalledWith(newSid, { serverNotify: false, haptic: false, allowStarting: true });
    // The switch round trip: session_switched, then a forced-full replay.
    _testMessageHandler.handle({ type: 'session_switched', sessionId: newSid, name: 'Rewind: Before refactor' });
    _testMessageHandler.handle({ type: 'claude_ready', sessionId: newSid });
    // A restored session whose chroxy history is empty gets NO replay frames from
    // the server (replayHistory returns early), so the notice must not depend on one.
    if (replay) {
      _testMessageHandler.handle({ type: 'history_replay_start', sessionId: newSid, fullHistory: true });
      _testMessageHandler.handle({ type: 'history_replay_end', sessionId: newSid, latestSeq: 0 });
    }
    return { store, messages: store.getState().sessionStates[newSid].messages as Array<Record<string, any>> };
  }

  it('filesOnly:false tells the user the conversation was branched, after the replay', () => {
    const { messages } = restoreAndSwitch({ mode: 'both', filesOnly: false }, 'rw-1');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'system',
      content: 'Rewound to checkpoint "Before refactor": files restored and the conversation branched into this new session',
    });
  });

  it('filesOnly:true tells the user the conversation was NOT rewound', () => {
    const { messages } = restoreAndSwitch({ mode: 'both', filesOnly: true }, 'rw-2');
    expect(messages).toHaveLength(1);
    expect(String(messages[0].content)).toContain('was not rewound');
    expect(String(messages[0].content)).not.toContain('branched into');
  });

  it('shows the notice when NO replay follows the switch (empty restored history)', () => {
    const { messages } = restoreAndSwitch({ mode: 'both', filesOnly: false }, 'rw-5', { replay: false });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ type: 'system' });
    expect(String(messages[0].content)).toContain('conversation branched');
  });

  it('keeps it exactly once when a wiping full replay follows a no-replay show', () => {
    const { store } = restoreAndSwitch({ mode: 'conversation', filesOnly: false }, 'rw-6', { replay: false });
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'rw-6', fullHistory: true });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 'rw-6', latestSeq: 0 });
    const messages = store.getState().sessionStates['rw-6'].messages as Array<Record<string, any>>;
    expect(messages.filter((m) => m.type === 'system')).toHaveLength(1);
  });

  it('a later unrelated replay does not re-add a notice that was already settled', () => {
    const { store } = restoreAndSwitch({ mode: 'both', filesOnly: false }, 'rw-7');
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'rw-7', fullHistory: true });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 'rw-7', latestSeq: 0 });
    const messages = store.getState().sessionStates['rw-7'].messages as Array<Record<string, any>>;
    expect(messages.filter((m) => m.type === 'system')).toHaveLength(0);
  });

  it('a legacy payload (no mode, no filesOnly) never claims a rewind', () => {
    const { messages } = restoreAndSwitch({}, 'rw-3');
    expect(String(messages[0].content)).toContain('was not rewound');
  });

  it('shows the notice once: a later replay of the same session does not re-add it', () => {
    const { store } = restoreAndSwitch({ mode: 'both', filesOnly: false }, 'rw-4');
    _testMessageHandler.handle({ type: 'history_replay_start', sessionId: 'rw-4', fullHistory: false });
    _testMessageHandler.handle({ type: 'history_replay_end', sessionId: 'rw-4', latestSeq: 0 });
    const messages = store.getState().sessionStates['rw-4'].messages as Array<Record<string, any>>;
    expect(messages.filter((m) => m.type === 'system')).toHaveLength(1);
  });
});

// #8584: the reading belongs to its session, even after the user switches tabs.
describe('session_pr_status mobile dispatch', () => {
  const snapshot = { type: 'session_pr_status', sessionId: 's1', generatedAt: '2026-10-13T00:00:00Z', branch: 'x', repo: null, pr: null, checks: null, merge: null, reason: 'session working directory is not a git repository' };
  it('files a valid snapshot under its own session rather than the active tab', () => {
    const store = createMockStore({ activeSessionId: 's2', sessionStates: { s1: createEmptySessionState(), s2: createEmptySessionState() } });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    _testMessageHandler.handle(snapshot);
    expect(store.getState().sessionStates.s1.prStatus).toEqual(snapshot);
    expect(store.getState().sessionStates.s2.prStatus).toBeUndefined();
  });
  it.each([{ ...snapshot, checks: 'green' }, { ...snapshot, sessionId: null }, { ...snapshot, sessionId: 'destroyed' }])('drops malformed or unattributable snapshots', message => {
    const store = createMockStore({ activeSessionId: 's1', sessionStates: { s1: createEmptySessionState() } });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
    _testMessageHandler.handle(message);
    expect(store.getState().sessionStates.s1.prStatus).toBeUndefined();
    expect(Object.keys(store.getState().sessionStates)).toEqual(['s1']);
  });
});

// #8240: use the actual WS handlers, and inspect the rendered projection after
// every frame, including the prefix/tail overlap before full replay commits.
describe('stable user input delivery and replay projection (#8240)', () => {
  let store: ReturnType<typeof createMockStore>;
  const state = () => store.getState() as any;
  const messages = (sessionId = 's1') => state().sessionStates[sessionId].messages;
  const setup = (held: any[] = []) => {
    resetAllHandlerState();
    resetReplayReconcile();
    store = createMockStore({
      activeSessionId: 's1', myClientId: 'me',
      sessions: [{ sessionId: 's1', name: 'S1' } as any, { sessionId: 's2', name: 'S2' } as any],
      sessionStates: {
        s1: { ...createEmptySessionState(), messages: held },
        s2: { ...createEmptySessionState() },
      },
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
  };
  const frame = (message: Record<string, unknown>) => {
    _testMessageHandler.handle(message);
    for (const sessionId of ['s1', 's2']) {
      const view = buildChatViewMessages(messages(sessionId), null);
      const ids = view.chatMessages.map(message => message.id);
      expect(new Set(ids).size).toBe(ids.length);
      const groupIds = view.displayGroups.flatMap(group => group.type === 'single'
        ? [group.message.id] : group.messages.map(message => message.id));
      expect(new Set(groupIds).size).toBe(groupIds.length);
    }
  };
  const live = (overrides: Record<string, unknown> = {}) => frame({
    type: 'user_input', sessionId: 's1', clientId: 'other',
    messageId: 'input-1', text: 'same prompt', timestamp: 1, ...overrides,
  });
  const start = (fullHistory: boolean) => frame({ type: 'history_replay_start', sessionId: 's1', fullHistory });
  const replay = (overrides: Record<string, unknown> = {}) => frame({
    type: 'message', messageType: 'user_input', sessionId: 's1',
    messageId: 'input-1', content: 'same prompt', timestamp: 1, historySeq: 1, ...overrides,
  });
  const end = () => frame({ type: 'history_replay_end', sessionId: 's1', latestSeq: 1 });
  afterEach(() => {
    clearDeltaBuffers();
    resetAllHandlerState();
    resetReplayReconcile();
  });

  it('deduplicates repeated live IDs in their session but keeps different IDs and sessions', () => {
    setup();
    live();
    live();
    expect(messages()).toHaveLength(1);

    live({ messageId: 'input-2' });
    live({ sessionId: 's2' });
    expect(messages().map((message: any) => message.id)).toEqual(['input-1', 'input-2']);
    expect(messages('s2').map((message: any) => message.id)).toEqual(['input-1']);


  });

  it('keeps optimistic input visible once throughout full replay and retains the authoritative tail', () => {
    const optimistic = { id: 'input-1', type: 'user_input', content: 'optimistic prompt', timestamp: 0 };
    setup([optimistic]);
    start(true);
    live(); // the cached prefix already owns this live delivery
    expect(messages()).toEqual([optimistic]);
    replay({ content: 'authoritative prompt', timestamp: 2 });
    expect(messages()).toHaveLength(2); // storage still owns both until replay_end
    expect(messages()[0]).toBe(optimistic);
    const view = buildChatViewMessages(messages(), null);
    expect(view.chatMessages).toHaveLength(1);
    expect(view.chatMessages[0]).toMatchObject({ id: 'input-1', content: 'authoritative prompt', timestamp: 2 });
    expect(view.storeMsgMap.get('input-1')).toBe(messages()[1]);
    live();
    expect(messages()).toHaveLength(2);
    end();
    expect(messages()).toEqual([expect.objectContaining({ id: 'input-1', content: 'authoritative prompt', timestamp: 2 })]);
    live();
    expect(messages()).toHaveLength(1);

  });

  it('keeps one daemon wake across delta replay and repeated live deliveries', () => {
    setup();
    live({ source: 'daemon', clientId: undefined });
    start(false);
    replay();
    live({ source: 'daemon', clientId: undefined });
    end();
    live({ source: 'daemon', clientId: undefined });
    expect(messages()).toHaveLength(1);

  });

  it('ignores a live echo of an input first received by replay', () => {
    setup();
    start(true);
    replay();
    live();
    expect(messages()).toHaveLength(1);
    end();
    live();
    expect(messages()).toHaveLength(1);

  });

  it('keeps a fresh live wake delivered during full replay when history repeats its ID', () => {
    setup([{ id: 'old-input', type: 'user_input', content: 'older', timestamp: 0 }]);
    start(true);
    live({ source: 'daemon', clientId: undefined });
    replay();
    live({ source: 'daemon', clientId: undefined });
    expect(messages().filter((message: any) => message.id === 'input-1')).toHaveLength(1);
    end();
    expect(messages().map((message: any) => message.id)).toEqual(['input-1']);

  });
});
