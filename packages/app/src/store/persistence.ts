/**
 * Client-side state persistence using AsyncStorage.
 *
 * Persists session state (messages, view mode, active session) across
 * app restarts. Large data (messages, terminal buffer) uses AsyncStorage
 * while sensitive data (tokens, URLs) remains in SecureStore.
 *
 * Sensitive blobs (message bodies, terminal buffer, session list) are
 * encrypted at rest with a key held in the OS keychain (see persist-crypto) —
 * AsyncStorage writes plaintext to the device filesystem, where backups /
 * extraction could read echoed secrets. Small non-sensitive identifiers
 * (view mode, active/last session IDs) stay plaintext.
 *
 * Data is debounced to avoid excessive writes on rapid message streams.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ChatMessage, SessionInfo } from './types';
import { encryptForStorage, decryptForStorage } from './persist-crypto';

const KEY_PREFIX = 'chroxy_persist_';
const KEY_VIEW_MODE = `${KEY_PREFIX}view_mode`;
const KEY_ACTIVE_SESSION = `${KEY_PREFIX}active_session_id`;
const KEY_TERMINAL_BUFFER = `${KEY_PREFIX}terminal_buffer`;
const KEY_SESSION_LIST = `${KEY_PREFIX}session_list`;
const KEY_LAST_CONVERSATION_ID = `${KEY_PREFIX}last_conversation_id`;
const KEY_REJECTED_CREDENTIAL = `${KEY_PREFIX}rejected_credential`;
/** #9938 — written only by cached-state-owner.ts, which orders it after a wipe. */
export const KEY_CACHED_STATE_OWNER = `${KEY_PREFIX}cached_state_owner`;

/** Max messages to persist per session (keeps storage bounded) */
const MAX_MESSAGES = 100;

/** Max terminal buffer size to persist (characters, ~50 KB for ASCII) */
const MAX_TERMINAL_SIZE = 50_000;

/** Valid view modes — used to validate persisted values */
const VALID_VIEW_MODES = ['chat', 'terminal', 'files', 'system'] as const;
type ViewMode = (typeof VALID_VIEW_MODES)[number];

/** View modes that should not be restored on cold start (transient views) */
const TRANSIENT_VIEW_MODES: ReadonlySet<string> = new Set(['system']);

function sessionMessagesKey(sessionId: string): string {
  return `${KEY_PREFIX}messages_${sessionId}`;
}

// ---------------------------------------------------------------------------
// Debounce factory — each caller gets independent timer/pending state
// ---------------------------------------------------------------------------

interface DebouncedPersister {
  schedule: (fn: () => Promise<void>) => void;
  cancel: () => void;
}

// #9938 — bumped by every wipe; a save that was scheduled (or already in flight
// past its timer) before the wipe must not write once the wipe has happened.
let _wipeEpoch = 0;

// #9938 — resolves whether cache writes may land: false until the previous owner
// of the stored cache is durably invalidated (see cancelPendingPersists), so
// nothing a new daemon writes can ever sit under another daemon's owner record.
let _cacheWritesMayLand: Promise<boolean> = Promise.resolve(true);

/** Cache writes may land again (the stored cache's owner is durably recorded). */
export function allowCacheWrites(): void {
  _cacheWritesMayLand = Promise.resolve(true);
}

/** Whether a cache write scheduled at `epoch` may land now. */
async function cacheWriteMayLand(epoch: number): Promise<boolean> {
  return (await _cacheWritesMayLand) && epoch === _wipeEpoch;
}

/** Create an independent debounced persister with its own timer */
function createDebouncedPersist(delayMs: number): DebouncedPersister {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: (() => Promise<void>) | null = null;

  return {
    schedule(fn: () => Promise<void>): void {
      pending = fn;
      if (timer) return;
      timer = setTimeout(async () => {
        timer = null;
        const save = pending;
        pending = null;
        if (save) {
          try {
            await save();
          } catch (err) {
            console.warn('[persist] Debounced save failed:', err);
          }
        }
      }, delayMs);
    },
    cancel(): void {
      if (timer) { clearTimeout(timer); timer = null; }
      pending = null;
    },
  };
}

// Separate debounce instances per data stream — prevents cross-clobbering
const _messagePersisters: Record<string, DebouncedPersister> = {};
const _terminalPersister = createDebouncedPersist(1000);
const _sessionListPersister = createDebouncedPersist(500);

/** Get or create a per-session message debouncer */
function getMessagePersister(sessionId: string): DebouncedPersister {
  if (!_messagePersisters[sessionId]) {
    _messagePersisters[sessionId] = createDebouncedPersist(500);
  }
  return _messagePersisters[sessionId];
}

// ---------------------------------------------------------------------------
// Save helpers
// ---------------------------------------------------------------------------

/** Persist messages for a specific session (per-session debounce to prevent cross-clobbering) */
export function persistSessionMessages(sessionId: string, messages: ChatMessage[]): void {
  const epoch = _wipeEpoch;
  getMessagePersister(sessionId).schedule(async () => {
    // Keep only the last N messages, strip large base64 data
    const trimmed = messages.slice(-MAX_MESSAGES).map(stripLargeData);
    // Encrypt at rest — message bodies can echo secrets (#5644).
    const blob = await encryptForStorage(JSON.stringify(trimmed));
    if (!(await cacheWriteMayLand(epoch))) return;
    await AsyncStorage.setItem(sessionMessagesKey(sessionId), blob);
  });
}

/** Persist the active view mode */
export async function persistViewMode(mode: ViewMode): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY_VIEW_MODE, mode);
  } catch {
    // Storage not available
  }
}

/** Persist the active session ID */
export async function persistActiveSession(sessionId: string | null): Promise<void> {
  try {
    if (!(await cacheWriteMayLand(_wipeEpoch))) return;
    if (sessionId) {
      await AsyncStorage.setItem(KEY_ACTIVE_SESSION, sessionId);
    } else {
      await AsyncStorage.removeItem(KEY_ACTIVE_SESSION);
    }
  } catch {
    // Storage not available
  }
}

/** Persist terminal buffer (debounced) */
export function persistTerminalBuffer(buffer: string): void {
  const epoch = _wipeEpoch;
  _terminalPersister.schedule(async () => {
    const trimmed = buffer.length > MAX_TERMINAL_SIZE
      ? buffer.slice(-MAX_TERMINAL_SIZE)
      : buffer;
    // Encrypt at rest — terminal output can echo secrets (#5644).
    const blob = await encryptForStorage(trimmed);
    if (!(await cacheWriteMayLand(epoch))) return;
    await AsyncStorage.setItem(KEY_TERMINAL_BUFFER, blob);
  });
}

/** Persist the session list (debounced) */
export function persistSessionList(sessions: SessionInfo[]): void {
  const epoch = _wipeEpoch;
  _sessionListPersister.schedule(async () => {
    // Encrypt at rest — session metadata carries cwd / names (#5644).
    const blob = await encryptForStorage(JSON.stringify(sessions));
    if (!(await cacheWriteMayLand(epoch))) return;
    await AsyncStorage.setItem(KEY_SESSION_LIST, blob);
  });
}

/** Persist the last active conversation ID for auto-resume on reconnect */
export async function persistLastConversationId(conversationId: string | null): Promise<void> {
  try {
    if (!(await cacheWriteMayLand(_wipeEpoch))) return;
    if (conversationId) {
      await AsyncStorage.setItem(KEY_LAST_CONVERSATION_ID, conversationId);
    } else {
      await AsyncStorage.removeItem(KEY_LAST_CONVERSATION_ID);
    }
  } catch {
    // Storage not available
  }
}

/** Load the last active conversation ID (used for auto-resume on server restart) */
export async function loadLastConversationId(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(KEY_LAST_CONVERSATION_ID);
  } catch {
    return null;
  }
}

/**
 * #9600 — marker for a credential the server rejected, so a restart does not re-dial it.
 * Holds a fingerprint of the token (never the token); `forget` means the wipe of the
 * saved record failed and must be retried.
 */
export interface RejectedCredentialMarker {
  fp: string;
  kind: 'blocked' | 'forget';
}

// Every marker read/write/remove runs through one chain, so a compare-then-remove can
// never interleave with a newer write.
let markerChain: Promise<unknown> = Promise.resolve();
function withMarkerChain<T>(fn: () => Promise<T>): Promise<T> {
  const run = markerChain.then(fn, fn);
  markerChain = run.catch(() => undefined);
  return run;
}

/** Write (or with null, remove) the marker. Resolves true when storage accepted it. */
export function persistRejectedCredential(marker: RejectedCredentialMarker | null): Promise<boolean> {
  return withMarkerChain(async () => {
    try {
      if (marker) {
        await AsyncStorage.setItem(KEY_REJECTED_CREDENTIAL, JSON.stringify(marker));
      } else {
        await AsyncStorage.removeItem(KEY_REJECTED_CREDENTIAL);
      }
      return true;
    } catch {
      // Never log the marker: it carries a token fingerprint.
      console.warn('[persist] Could not update the rejected-credential marker');
      return false;
    }
  });
}

async function readRejectedCredential(): Promise<RejectedCredentialMarker | null> {
  try {
    const raw = await AsyncStorage.getItem(KEY_REJECTED_CREDENTIAL);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.fp === 'string' && (parsed.kind === 'blocked' || parsed.kind === 'forget')) {
      return { fp: parsed.fp, kind: parsed.kind };
    }
  } catch {
    // Storage not available or corrupt
  }
  return null;
}

export function loadRejectedCredential(): Promise<RejectedCredentialMarker | null> {
  return withMarkerChain(readRejectedCredential);
}

/** Remove the marker only if it still belongs to `fp` (a newer marker survives). */
export function removeRejectedCredentialIf(fp: string): Promise<boolean> {
  return withMarkerChain(async () => {
    const marker = await readRejectedCredential();
    if (!marker || marker.fp !== fp) return false;
    try {
      await AsyncStorage.removeItem(KEY_REJECTED_CREDENTIAL);
      return true;
    } catch {
      console.warn('[persist] Could not update the rejected-credential marker');
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// Load helpers
// ---------------------------------------------------------------------------

export interface PersistedState {
  viewMode: ViewMode | null;
  activeSessionId: string | null;
  terminalBuffer: string | null;
}

/** Load all persisted state on app startup */
export async function loadPersistedState(): Promise<PersistedState> {
  try {
    const [viewMode, activeSessionId, terminalBuffer] = await AsyncStorage.multiGet([
      KEY_VIEW_MODE,
      KEY_ACTIVE_SESSION,
      KEY_TERMINAL_BUFFER,
    ]);
    // Validate viewMode against allowed values (guards against stale/corrupt data)
    // Transient views (e.g. 'system') reset to 'chat' on cold start
    const rawViewMode = viewMode[1];
    const validatedViewMode: ViewMode | null =
      rawViewMode && (VALID_VIEW_MODES as readonly string[]).includes(rawViewMode)
        ? TRANSIENT_VIEW_MODES.has(rawViewMode) ? 'chat' : (rawViewMode as ViewMode)
        : null;
    // Terminal buffer is encrypted at rest — decrypt; a legacy-plaintext or
    // undecryptable value yields null (treated as absent, re-populates live).
    const terminalBuffer_decrypted = await decryptForStorage(terminalBuffer[1]);
    return {
      viewMode: validatedViewMode,
      activeSessionId: activeSessionId[1] || null,
      terminalBuffer: terminalBuffer_decrypted,
    };
  } catch {
    return { viewMode: null, activeSessionId: null, terminalBuffer: null };
  }
}

/** Load persisted messages for a specific session */
export async function loadSessionMessages(sessionId: string): Promise<ChatMessage[]> {
  try {
    const blob = await AsyncStorage.getItem(sessionMessagesKey(sessionId));
    // Decrypt at rest — legacy-plaintext / undecryptable → null → empty (#5644).
    const raw = await decryptForStorage(blob);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Load persisted session list */
export async function loadSessionList(): Promise<SessionInfo[]> {
  try {
    const blob = await AsyncStorage.getItem(KEY_SESSION_LIST);
    // Decrypt at rest — legacy-plaintext / undecryptable → null → empty (#5644).
    const raw = await decryptForStorage(blob);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Load cached messages for multiple sessions at once */
export async function loadAllSessionMessages(
  sessionIds: string[],
): Promise<Record<string, ChatMessage[]>> {
  const result: Record<string, ChatMessage[]> = {};
  await Promise.all(
    sessionIds.map(async (id) => {
      result[id] = await loadSessionMessages(id);
    }),
  );
  return result;
}

// ---------------------------------------------------------------------------
// Clear
// ---------------------------------------------------------------------------

/** Clear persisted data for a specific destroyed/timed-out session (#797) */
export async function clearPersistedSession(sessionId: string): Promise<void> {
  try {
    const key = sessionMessagesKey(sessionId);
    await AsyncStorage.removeItem(key);
  } catch {
    // Storage not available
  }
}

/**
 * Discard every debounced write not yet flushed, and void any already encrypting.
 * #9938 — with `writesMayLand`, every later cache write waits for it and is
 * dropped if it resolves false.
 */
export function cancelPendingPersists(writesMayLand?: Promise<boolean>): void {
  _wipeEpoch++;
  if (writesMayLand) _cacheWritesMayLand = writesMayLand;
  for (const persister of Object.values(_messagePersisters)) persister.cancel();
  _terminalPersister.cancel();
  _sessionListPersister.cancel();
}

/**
 * Remove the stored session data without touching pending writes. Resolves false
 * when storage refused (the data may still be there); never rejects.
 * #9600: the rejected-credential marker is not session history; it outlives this wipe.
 * #9938: the cache owner record is removed by its own module, in order.
 */
export async function removePersistedSessionData(): Promise<boolean> {
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const persistKeys = allKeys.filter(k => k.startsWith(KEY_PREFIX) && k !== KEY_REJECTED_CREDENTIAL && k !== KEY_CACHED_STATE_OWNER);
    if (persistKeys.length > 0) {
      await AsyncStorage.multiRemove(persistKeys);
    }
    return true;
  } catch {
    // Storage not available
    return false;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Reset module-level debounce state for deterministic testing */
export function _resetForTesting(): void {
  _cacheWritesMayLand = Promise.resolve(true);
  for (const persister of Object.values(_messagePersisters)) {
    persister.cancel();
  }
  // Clear the per-session map so tests start fresh
  for (const key of Object.keys(_messagePersisters)) {
    delete _messagePersisters[key];
  }
  _terminalPersister.cancel();
  _sessionListPersister.cancel();
}

/** Strip base64 image data from messages to keep storage bounded */
function stripLargeData(msg: ChatMessage): ChatMessage {
  if (!msg.toolResultImages?.length && !msg.attachments?.length) return msg;
  return {
    ...msg,
    // Always strip base64 image data — it's not useful after restart
    toolResultImages: msg.toolResultImages?.map(img => ({
      ...img,
      data: img.data ? '[image data stripped for storage]' : img.data,
    })),
    // Attachments should already have data cleared after send, but be safe
    attachments: msg.attachments?.map(att => ({
      ...att,
      uri: att.uri.startsWith('data:') ? '[data stripped]' : att.uri,
    })),
  };
}
