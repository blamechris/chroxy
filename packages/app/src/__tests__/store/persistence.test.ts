/**
 * Tests for client-side state persistence module.
 *
 * Uses the AsyncStorage mock from jest.setup.js (in-memory store).
 * Debounced functions use fake timers for deterministic, fast execution.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  persistSessionMessages,
  persistViewMode,
  persistActiveSession,
  persistTerminalBuffer,
  persistSessionList,
  loadPersistedState,
  loadSessionMessages,
  loadSessionList,
  loadAllSessionMessages,
  clearPersistedState,
  setPersistNamespace,
  deleteCacheNamespace,
  _resetForTesting,
} from '../../store/persistence';
import type { ChatMessage, SessionInfo } from '../../store/types';

function makeMsg(id: string, overrides?: Partial<ChatMessage>): ChatMessage {
  return {
    id,
    type: 'response',
    content: `Message ${id}`,
    timestamp: Date.now(),
    ...overrides,
  };
}

// #9938 — cached state is written to the verified daemon's namespace.
const NS = 'fixture-daemon';
const nsKey = (field: string, ns = NS) => `chroxy_persist_ns_${ns}_${field}`;

beforeEach(async () => {
  jest.useFakeTimers();
  _resetForTesting();
  setPersistNamespace(NS);
  await AsyncStorage.clear();
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// persistViewMode / loadPersistedState
// ---------------------------------------------------------------------------

describe('persistViewMode', () => {
  it('persists and loads view mode', async () => {
    await persistViewMode('terminal');
    const state = await loadPersistedState();
    expect(state.viewMode).toBe('terminal');
  });

  it('validates view mode against allowed values', async () => {
    await AsyncStorage.setItem('chroxy_persist_view_mode', 'invalid_mode');
    const state = await loadPersistedState();
    expect(state.viewMode).toBeNull();
  });

  it('accepts all valid view modes', async () => {
    for (const mode of ['chat', 'terminal', 'files'] as const) {
      await persistViewMode(mode);
      const state = await loadPersistedState();
      expect(state.viewMode).toBe(mode);
    }
  });

  it('resets transient view modes to chat on load', async () => {
    await persistViewMode('system');
    const state = await loadPersistedState();
    expect(state.viewMode).toBe('chat');
  });
});

// ---------------------------------------------------------------------------
// persistActiveSession
// ---------------------------------------------------------------------------

describe('persistActiveSession', () => {
  it('persists and loads active session ID', async () => {
    await persistActiveSession('session-123');
    const state = await loadPersistedState();
    expect(state.activeSessionId).toBe('session-123');
  });

  it('removes session ID when null', async () => {
    await persistActiveSession('session-123');
    await persistActiveSession(null);
    const state = await loadPersistedState();
    expect(state.activeSessionId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// persistSessionMessages / loadSessionMessages
// ---------------------------------------------------------------------------

describe('persistSessionMessages', () => {
  it('persists and loads messages for a session', async () => {
    const messages = [makeMsg('1'), makeMsg('2')];
    persistSessionMessages('s1', messages);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionMessages('s1');
    expect(loaded).toHaveLength(2);
    expect(loaded[0].id).toBe('1');
    expect(loaded[1].id).toBe('2');
  });

  it('trims to MAX_MESSAGES (100)', async () => {
    const messages = Array.from({ length: 120 }, (_, i) => makeMsg(`m-${i}`));
    persistSessionMessages('s1', messages);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionMessages('s1');
    expect(loaded).toHaveLength(100);
    expect(loaded[0].id).toBe('m-20');
  });

  it('strips base64 image data from toolResultImages', async () => {
    const messages = [
      makeMsg('img-1', {
        toolResultImages: [
          { mediaType: 'image/png', data: 'iVBORw0KGgoAAAANS...' },
        ],
      }),
    ];
    persistSessionMessages('s1', messages);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionMessages('s1');
    expect(loaded[0].toolResultImages![0].data).toBe('[image data stripped for storage]');
  });

  it('strips data: URIs from attachments', async () => {
    const messages = [
      makeMsg('att-1', {
        attachments: [
          { id: 'a1', type: 'image', uri: 'data:image/png;base64,abc', name: 'photo.png', mediaType: 'image/png', size: 1000 },
        ],
      }),
    ];
    persistSessionMessages('s1', messages);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionMessages('s1');
    expect(loaded[0].attachments![0].uri).toBe('[data stripped]');
  });

  it('preserves non-data: attachment URIs', async () => {
    const messages = [
      makeMsg('att-2', {
        attachments: [
          { id: 'a2', type: 'document', uri: 'file:///doc.pdf', name: 'doc.pdf', mediaType: 'application/pdf', size: 500 },
        ],
      }),
    ];
    persistSessionMessages('s1', messages);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionMessages('s1');
    expect(loaded[0].attachments![0].uri).toBe('file:///doc.pdf');
  });

  it('debounces rapid calls (only last wins)', async () => {
    persistSessionMessages('s1', [makeMsg('a')]);
    persistSessionMessages('s1', [makeMsg('b')]);
    persistSessionMessages('s1', [makeMsg('c')]);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionMessages('s1');
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe('c');
  });

  it('returns empty array for missing session', async () => {
    const loaded = await loadSessionMessages('nonexistent');
    expect(loaded).toEqual([]);
  });

  it('returns empty array for corrupt JSON', async () => {
    await AsyncStorage.setItem(nsKey('messages_s1'), 'not json');
    const loaded = await loadSessionMessages('s1');
    expect(loaded).toEqual([]);
  });

  it('returns empty array when stored value is not an array', async () => {
    await AsyncStorage.setItem(nsKey('messages_s1'), JSON.stringify({ bad: true }));
    const loaded = await loadSessionMessages('s1');
    expect(loaded).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// persistTerminalBuffer
// ---------------------------------------------------------------------------

describe('persistTerminalBuffer', () => {
  it('persists and loads terminal buffer', async () => {
    persistTerminalBuffer('hello terminal');
    await jest.advanceTimersByTimeAsync(1000);

    const state = await loadPersistedState();
    expect(state.terminalBuffer).toBe('hello terminal');
  });

  it('truncates to MAX_TERMINAL_SIZE (50000 chars)', async () => {
    const bigBuffer = 'x'.repeat(60000);
    persistTerminalBuffer(bigBuffer);
    await jest.advanceTimersByTimeAsync(1000);

    const state = await loadPersistedState();
    expect(state.terminalBuffer!.length).toBe(50000);
  });
});

// ---------------------------------------------------------------------------
// loadPersistedState
// ---------------------------------------------------------------------------

describe('loadPersistedState', () => {
  it('returns nulls when nothing persisted', async () => {
    const state = await loadPersistedState();
    expect(state.viewMode).toBeNull();
    expect(state.activeSessionId).toBeNull();
    expect(state.terminalBuffer).toBeNull();
  });

  it('handles AsyncStorage errors gracefully', async () => {
    (AsyncStorage.multiGet as jest.Mock).mockRejectedValueOnce(new Error('fail'));
    const state = await loadPersistedState();
    expect(state).toEqual({ viewMode: null, activeSessionId: null, terminalBuffer: null });
  });
});

// ---------------------------------------------------------------------------
// clearPersistedState
// ---------------------------------------------------------------------------

describe('clearPersistedState', () => {
  it('removes only chroxy_persist_ keys', async () => {
    await AsyncStorage.setItem('chroxy_persist_view_mode', 'chat');
    await AsyncStorage.setItem('chroxy_persist_active_session_id', 's1');
    await AsyncStorage.setItem('unrelated_key', 'keep me');

    await clearPersistedState();

    const allKeys = await AsyncStorage.getAllKeys();
    expect(allKeys).toContain('unrelated_key');
    expect(allKeys).not.toContain('chroxy_persist_view_mode');
    expect(allKeys).not.toContain('chroxy_persist_active_session_id');
  });

  it('keeps the rejected-credential marker (#9600)', async () => {
    await AsyncStorage.setItem('chroxy_persist_rejected_credential', '{"fp":"x","kind":"forget"}');
    await AsyncStorage.setItem('chroxy_persist_view_mode', 'chat');
    await clearPersistedState();
    const allKeys = await AsyncStorage.getAllKeys();
    expect(allKeys).toContain('chroxy_persist_rejected_credential');
    expect(allKeys).not.toContain('chroxy_persist_view_mode');
  });

  it('does not fail when no persist keys exist', async () => {
    await expect(clearPersistedState()).resolves.not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// persistSessionList / loadSessionList
// ---------------------------------------------------------------------------

function makeSession(id: string, overrides?: Partial<SessionInfo>): SessionInfo {
  return {
    sessionId: id,
    name: `Session ${id}`,
    cwd: '/tmp',
    type: 'cli',
    hasTerminal: false,
    model: 'claude-opus-4-6',
    permissionMode: 'approve',
    isBusy: false,
    createdAt: Date.now(),
    conversationId: null,
    ...overrides,
  };
}

describe('persistSessionList', () => {
  it('persists and loads session list', async () => {
    const sessions = [makeSession('s1'), makeSession('s2')];
    persistSessionList(sessions);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionList();
    expect(loaded).toHaveLength(2);
    expect(loaded[0].sessionId).toBe('s1');
    expect(loaded[1].sessionId).toBe('s2');
  });

  it('debounces rapid updates', async () => {
    persistSessionList([makeSession('a')]);
    persistSessionList([makeSession('b')]);
    persistSessionList([makeSession('c')]);
    await jest.advanceTimersByTimeAsync(500);

    const loaded = await loadSessionList();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].sessionId).toBe('c');
  });

  it('returns empty array when nothing persisted', async () => {
    const loaded = await loadSessionList();
    expect(loaded).toEqual([]);
  });

  it('returns empty array for corrupt JSON', async () => {
    await AsyncStorage.setItem(nsKey('session_list'), 'not json');
    const loaded = await loadSessionList();
    expect(loaded).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// loadAllSessionMessages
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// At-rest encryption + legacy migration (#5644)
// ---------------------------------------------------------------------------

describe('at-rest encryption', () => {
  it('stores message blobs encrypted (ciphertext on disk, not plaintext)', async () => {
    persistSessionMessages('s1', [makeMsg('secret', { content: 'sk-LIVE-TOKEN-xyz' })]);
    await jest.advanceTimersByTimeAsync(500);

    const onDisk = await AsyncStorage.getItem(nsKey('messages_s1'));
    expect(onDisk).toBeTruthy();
    expect(onDisk!.startsWith('v1:')).toBe(true);
    expect(onDisk).not.toContain('sk-LIVE-TOKEN-xyz');

    // ...but decrypts back to the original on load.
    const loaded = await loadSessionMessages('s1');
    expect(loaded[0].content).toBe('sk-LIVE-TOKEN-xyz');
  });

  it('stores terminal buffer encrypted on disk', async () => {
    persistTerminalBuffer('export API_KEY=sk-LIVE-9999');
    await jest.advanceTimersByTimeAsync(1000);

    const onDisk = await AsyncStorage.getItem(nsKey('terminal_buffer'));
    expect(onDisk!.startsWith('v1:')).toBe(true);
    expect(onDisk).not.toContain('sk-LIVE-9999');

    const state = await loadPersistedState();
    expect(state.terminalBuffer).toBe('export API_KEY=sk-LIVE-9999');
  });

  it('migrates a legacy-plaintext message blob to empty without crashing', async () => {
    // A blob written before the encryption change — raw JSON, no v1: prefix.
    await AsyncStorage.setItem(
      nsKey('messages_legacy'),
      JSON.stringify([makeMsg('old')]),
    );
    const loaded = await loadSessionMessages('legacy');
    expect(loaded).toEqual([]);
  });

  it('migrates a legacy-plaintext terminal buffer to null without crashing', async () => {
    await AsyncStorage.setItem(nsKey('terminal_buffer'), 'legacy plaintext output');
    const state = await loadPersistedState();
    expect(state.terminalBuffer).toBeNull();
  });

  it('migrates a legacy-plaintext session list to empty without crashing', async () => {
    await AsyncStorage.setItem(
      nsKey('session_list'),
      JSON.stringify([makeSession('old')]),
    );
    const loaded = await loadSessionList();
    expect(loaded).toEqual([]);
  });
});

describe('loadAllSessionMessages', () => {
  it('loads messages for multiple sessions', async () => {
    // Persist s1, flush, then persist s2 (single debouncer — must flush between)
    persistSessionMessages('s1', [makeMsg('m1')]);
    await jest.advanceTimersByTimeAsync(500);
    persistSessionMessages('s2', [makeMsg('m2'), makeMsg('m3')]);
    await jest.advanceTimersByTimeAsync(500);

    const result = await loadAllSessionMessages(['s1', 's2']);
    expect(result['s1']).toHaveLength(1);
    expect(result['s1'][0].id).toBe('m1');
    expect(result['s2']).toHaveLength(2);
  });

  it('returns empty arrays for sessions with no cached messages', async () => {
    const result = await loadAllSessionMessages(['nonexistent']);
    expect(result['nonexistent']).toEqual([]);
  });

  it('handles empty session list', async () => {
    const result = await loadAllSessionMessages([]);
    expect(Object.keys(result)).toHaveLength(0);
  });
});

describe('per-daemon namespaces (#9938)', () => {
  it('drops writes while no daemon is verified', async () => {
    setPersistNamespace(null);
    persistSessionMessages('s1', [makeMsg('m1')]);
    persistSessionList([makeSession('s1')]);
    persistTerminalBuffer('output');
    await persistActiveSession('s1');
    await jest.advanceTimersByTimeAsync(2000);
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
  });

  it('a write lands in the namespace set when it was scheduled', async () => {
    persistSessionList([makeSession('s1')]);
    setPersistNamespace('other-daemon');
    await jest.advanceTimersByTimeAsync(500);
    expect(await loadSessionList(NS)).toHaveLength(1);
    expect(await loadSessionList('other-daemon')).toEqual([]);
  });

  it('loads read only the namespace they name', async () => {
    await persistActiveSession('s1');
    expect((await loadPersistedState(NS)).activeSessionId).toBe('s1');
    expect((await loadPersistedState('other-daemon')).activeSessionId).toBeNull();
    expect((await loadPersistedState(null)).activeSessionId).toBeNull();
  });

  it('deleteCacheNamespace removes only that namespace and reports a refused removal', async () => {
    await persistActiveSession('s1');
    setPersistNamespace('other-daemon');
    await persistActiveSession('s2');
    await persistViewMode('terminal');

    (AsyncStorage.multiRemove as jest.Mock).mockImplementationOnce(() => Promise.reject(new Error('busy')));
    expect(await deleteCacheNamespace(NS)).toBe(false);
    expect(await AsyncStorage.getItem(nsKey('active_session_id'))).toBe('s1');

    expect(await deleteCacheNamespace(NS)).toBe(true);
    const keys = await AsyncStorage.getAllKeys();
    expect(keys).not.toContain(nsKey('active_session_id'));
    expect(keys).toContain(nsKey('active_session_id', 'other-daemon'));
    expect(keys).toContain('chroxy_persist_view_mode');
  });
});
