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
 *
 * #9938 — every daemon's cached state lives in its own namespace:
 * `chroxy_persist_ns_<id>_<field>`, where `<id>` is a hash of the daemon's
 * verified identity key, or of its endpoint URL for a daemon without one. Writes
 * go to the namespace set by `setPersistNamespace()` when they are scheduled, and
 * are dropped while none is set (a dial whose daemon is not verified yet). Loads
 * name the namespace explicitly. A namespace is never relabelled or shared, so a
 * wipe, a failed wipe or a slow wipe of one daemon's data cannot touch or expose
 * another's. Only the view mode and the rejected-credential marker are global.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ChatMessage, SessionInfo } from './types';
import { encryptForStorage, decryptForStorage } from './persist-crypto';
import { namespaceForIdentity, namespaceForUrl } from './cache-namespace-id';

const KEY_PREFIX = 'chroxy_persist_';
const KEY_VIEW_MODE = `${KEY_PREFIX}view_mode`;
const KEY_REJECTED_CREDENTIAL = `${KEY_PREFIX}rejected_credential`;
const KEY_NS_PREFIX = `${KEY_PREFIX}ns_`;
/** Unreleased #9938 development builds kept one shared cache labelled by this record. */
const KEY_LEGACY_CACHE_OWNER = `${KEY_PREFIX}cached_state_owner`;

// Per-daemon fields, suffixed to the namespace prefix.
const FIELD_ACTIVE_SESSION = 'active_session_id';
const FIELD_TERMINAL_BUFFER = 'terminal_buffer';
const FIELD_SESSION_LIST = 'session_list';
const FIELD_LAST_CONVERSATION_ID = 'last_conversation_id';
const FIELD_TOUCHED = 'touched';
const LEGACY_FIELDS = [FIELD_ACTIVE_SESSION, FIELD_TERMINAL_BUFFER, FIELD_SESSION_LIST, FIELD_LAST_CONVERSATION_ID];

/** Cached daemons kept on disk: the current one plus the most recently used others. */
export const MAX_CACHE_NAMESPACES = 3;

/** Max messages to persist per session (keeps storage bounded) */
const MAX_MESSAGES = 100;

/** Max terminal buffer size to persist (characters, ~50 KB for ASCII) */
const MAX_TERMINAL_SIZE = 50_000;

/** Valid view modes — used to validate persisted values */
const VALID_VIEW_MODES = ['chat', 'terminal', 'files', 'system'] as const;
type ViewMode = (typeof VALID_VIEW_MODES)[number];

/** View modes that should not be restored on cold start (transient views) */
const TRANSIENT_VIEW_MODES: ReadonlySet<string> = new Set(['system']);

function nsPrefix(ns: string): string {
  return `${KEY_NS_PREFIX}${ns}_`;
}

function nsKey(ns: string, field: string): string {
  return `${nsPrefix(ns)}${field}`;
}

function sessionMessagesKey(ns: string, sessionId: string): string {
  return nsKey(ns, `messages_${sessionId}`);
}

// ---------------------------------------------------------------------------
// Namespaces (#9938)
// ---------------------------------------------------------------------------

let _writeNamespace: string | null = null;

/** Where persistence writes go from now on; null drops them (no verified daemon). */
export function setPersistNamespace(ns: string | null): void {
  _writeNamespace = ns;
}

export function getPersistNamespace(): string | null {
  return _writeNamespace;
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
  const ns = _writeNamespace;
  if (!ns) return;
  const epoch = _wipeEpoch;
  getMessagePersister(sessionId).schedule(async () => {
    // Keep only the last N messages, strip large base64 data
    const trimmed = messages.slice(-MAX_MESSAGES).map(stripLargeData);
    // Encrypt at rest — message bodies can echo secrets (#5644).
    const blob = await encryptForStorage(JSON.stringify(trimmed));
    await prepareCacheStorage();
    if (epoch !== _wipeEpoch) return;
    await AsyncStorage.setItem(sessionMessagesKey(ns, sessionId), blob);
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

/** Set (or with null, remove) one plaintext field of the current namespace. */
async function persistNamespacedField(field: string, value: string | null): Promise<void> {
  const ns = _writeNamespace;
  if (!ns) return;
  try {
    await prepareCacheStorage();
    if (value) {
      await AsyncStorage.setItem(nsKey(ns, field), value);
    } else {
      await AsyncStorage.removeItem(nsKey(ns, field));
    }
  } catch {
    // Storage not available
  }
}

/** Persist the active session ID */
export async function persistActiveSession(sessionId: string | null): Promise<void> {
  await persistNamespacedField(FIELD_ACTIVE_SESSION, sessionId);
}

/** Persist terminal buffer (debounced) */
export function persistTerminalBuffer(buffer: string): void {
  const ns = _writeNamespace;
  if (!ns) return;
  const epoch = _wipeEpoch;
  _terminalPersister.schedule(async () => {
    const trimmed = buffer.length > MAX_TERMINAL_SIZE
      ? buffer.slice(-MAX_TERMINAL_SIZE)
      : buffer;
    // Encrypt at rest — terminal output can echo secrets (#5644).
    const blob = await encryptForStorage(trimmed);
    await prepareCacheStorage();
    if (epoch !== _wipeEpoch) return;
    await AsyncStorage.setItem(nsKey(ns, FIELD_TERMINAL_BUFFER), blob);
  });
}

/** Persist the session list (debounced) */
export function persistSessionList(sessions: SessionInfo[]): void {
  const ns = _writeNamespace;
  if (!ns) return;
  const epoch = _wipeEpoch;
  _sessionListPersister.schedule(async () => {
    // Encrypt at rest — session metadata carries cwd / names (#5644).
    const blob = await encryptForStorage(JSON.stringify(sessions));
    await prepareCacheStorage();
    if (epoch !== _wipeEpoch) return;
    await AsyncStorage.setItem(nsKey(ns, FIELD_SESSION_LIST), blob);
  });
}

/** Persist the last active conversation ID for auto-resume on reconnect */
export async function persistLastConversationId(conversationId: string | null): Promise<void> {
  await persistNamespacedField(FIELD_LAST_CONVERSATION_ID, conversationId);
}

/** Load the last active conversation ID (used for auto-resume on server restart) */
export async function loadLastConversationId(ns: string | null = _writeNamespace): Promise<string | null> {
  if (!ns) return null;
  try {
    return await AsyncStorage.getItem(nsKey(ns, FIELD_LAST_CONVERSATION_ID));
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

/**
 * Load persisted state on app startup: the (global) view mode, and the active
 * session and terminal buffer of namespace `ns` (none when `ns` is null).
 */
export async function loadPersistedState(ns: string | null = _writeNamespace): Promise<PersistedState> {
  try {
    const [viewMode, activeSessionId, terminalBuffer] = await AsyncStorage.multiGet(ns
      ? [KEY_VIEW_MODE, nsKey(ns, FIELD_ACTIVE_SESSION), nsKey(ns, FIELD_TERMINAL_BUFFER)]
      : [KEY_VIEW_MODE]);
    // Validate viewMode against allowed values (guards against stale/corrupt data)
    // Transient views (e.g. 'system') reset to 'chat' on cold start
    const rawViewMode = viewMode[1];
    const validatedViewMode: ViewMode | null =
      rawViewMode && (VALID_VIEW_MODES as readonly string[]).includes(rawViewMode)
        ? TRANSIENT_VIEW_MODES.has(rawViewMode) ? 'chat' : (rawViewMode as ViewMode)
        : null;
    // Terminal buffer is encrypted at rest — decrypt; a legacy-plaintext or
    // undecryptable value yields null (treated as absent, re-populates live).
    const terminalBuffer_decrypted = terminalBuffer ? await decryptForStorage(terminalBuffer[1]) : null;
    return {
      viewMode: validatedViewMode,
      activeSessionId: activeSessionId?.[1] || null,
      terminalBuffer: terminalBuffer_decrypted,
    };
  } catch {
    return { viewMode: null, activeSessionId: null, terminalBuffer: null };
  }
}

/** Load persisted messages for a specific session of namespace `ns` */
export async function loadSessionMessages(sessionId: string, ns: string | null = _writeNamespace): Promise<ChatMessage[]> {
  if (!ns) return [];
  try {
    const blob = await AsyncStorage.getItem(sessionMessagesKey(ns, sessionId));
    // Decrypt at rest — legacy-plaintext / undecryptable → null → empty (#5644).
    const raw = await decryptForStorage(blob);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Load the persisted session list of namespace `ns` */
export async function loadSessionList(ns: string | null = _writeNamespace): Promise<SessionInfo[]> {
  if (!ns) return [];
  try {
    const blob = await AsyncStorage.getItem(nsKey(ns, FIELD_SESSION_LIST));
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
  ns: string | null = _writeNamespace,
): Promise<Record<string, ChatMessage[]>> {
  const result: Record<string, ChatMessage[]> = {};
  await Promise.all(
    sessionIds.map(async (id) => {
      result[id] = await loadSessionMessages(id, ns);
    }),
  );
  return result;
}

// ---------------------------------------------------------------------------
// Clear
// ---------------------------------------------------------------------------

/** Clear persisted data for a specific destroyed/timed-out session (#797) */
export async function clearPersistedSession(sessionId: string, ns: string | null = _writeNamespace): Promise<void> {
  if (!ns) return;
  try {
    const key = sessionMessagesKey(ns, sessionId);
    await AsyncStorage.removeItem(key);
  } catch {
    // Storage not available
  }
}

/** Discard every debounced write not yet flushed, and void any already encrypting. */
export function cancelPendingPersists(): void {
  _wipeEpoch++;
  for (const persister of Object.values(_messagePersisters)) persister.cancel();
  _terminalPersister.cancel();
  _sessionListPersister.cancel();
}

/**
 * Clear all persisted session data, every daemon's (e.g., on "Clear Session History").
 * #9600: the rejected-credential marker is not session history; it outlives this wipe.
 */
export async function clearPersistedState(): Promise<void> {
  cancelPendingPersists();
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const persistKeys = allKeys.filter(k => k.startsWith(KEY_PREFIX) && k !== KEY_REJECTED_CREDENTIAL);
    if (persistKeys.length > 0) {
      await AsyncStorage.multiRemove(persistKeys);
    }
  } catch {
    // Storage not available
  }
}

/**
 * Delete one daemon's namespace. Touches no other key, so it cannot race another
 * daemon's writes; a failure leaves only that daemon's data, which nothing else
 * reads. Resolves false when storage refused.
 */
export async function deleteCacheNamespace(ns: string): Promise<boolean> {
  try {
    const prefix = nsPrefix(ns);
    const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(prefix));
    if (keys.length > 0) await AsyncStorage.multiRemove(keys);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark `ns` as just used and keep at most MAX_CACHE_NAMESPACES namespaces on
 * disk: `ns` plus the most recently used others; the oldest are deleted.
 */
export async function touchCacheNamespace(ns: string): Promise<void> {
  try {
    await prepareCacheStorage();
    await AsyncStorage.setItem(nsKey(ns, FIELD_TOUCHED), String(Date.now()));
    const keys = await AsyncStorage.getAllKeys();
    const namespaces = new Set<string>();
    for (const k of keys) {
      if (!k.startsWith(KEY_NS_PREFIX)) continue;
      const id = k.slice(KEY_NS_PREFIX.length).split('_')[0];
      if (id && id !== ns) namespaces.add(id);
    }
    if (namespaces.size <= MAX_CACHE_NAMESPACES - 1) return;
    const others = [...namespaces];
    const touched = await AsyncStorage.multiGet(others.map((id) => nsKey(id, FIELD_TOUCHED)));
    const ranked = others
      .map((id, i) => ({ id, at: Number(touched[i]?.[1]) || 0 }))
      .sort((a, b) => b.at - a.at);
    for (const { id } of ranked.slice(MAX_CACHE_NAMESPACES - 1)) await deleteCacheNamespace(id);
  } catch {
    // Storage not available: retried on the next connect
  }
}

/** Parse the unreleased owner record into the namespace it named, or null. */
function legacyOwnerNamespace(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.identityKey === 'string' && parsed.identityKey) return namespaceForIdentity(parsed.identityKey);
    if (typeof parsed?.url === 'string' && parsed.url) return namespaceForUrl(parsed.url);
  } catch {
    // corrupt
  }
  return null;
}

/**
 * One-time upgrade from the shared, un-namespaced cache. Its data moves into the
 * namespace a readable owner record names (unreleased #9938 builds wrote one);
 * without one there is no way to tell whose it is, so it is discarded. A key
 * already present in the namespace is newer and is kept. Never rejects; a
 * failure leaves the old keys for the next start, and nothing reads them.
 */
async function migrateSharedCache(): Promise<void> {
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const legacy = allKeys.filter((k) => k.startsWith(KEY_PREFIX) && !k.startsWith(KEY_NS_PREFIX)
      && (LEGACY_FIELDS.some((f) => k === `${KEY_PREFIX}${f}`) || k.startsWith(`${KEY_PREFIX}messages_`)));
    const hasOwner = allKeys.includes(KEY_LEGACY_CACHE_OWNER);
    if (legacy.length === 0 && !hasOwner) return;
    const ns = hasOwner ? legacyOwnerNamespace(await AsyncStorage.getItem(KEY_LEGACY_CACHE_OWNER)) : null;
    if (ns && legacy.length > 0) {
      const values = await AsyncStorage.multiGet(legacy);
      const moves = values
        .filter(([, v]) => v !== null)
        .map(([k, v]) => [nsKey(ns, k.slice(KEY_PREFIX.length)), v as string] as [string, string])
        .filter(([target]) => !allKeys.includes(target));
      if (moves.length > 0) await AsyncStorage.multiSet(moves);
      await AsyncStorage.setItem(nsKey(ns, FIELD_TOUCHED), String(Date.now()));
    }
    await AsyncStorage.multiRemove([...legacy, ...(hasOwner ? [KEY_LEGACY_CACHE_OWNER] : [])]);
  } catch {
    // retried on the next start
  }
}

let _storageReady: Promise<void> | null = null;

/** Run the one-time storage upgrade (memoised); writes and loads wait for it. Start it at app init. */
export function prepareCacheStorage(): Promise<void> {
  if (!_storageReady) _storageReady = migrateSharedCache();
  return _storageReady;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Reset module-level debounce state for deterministic testing */
export function _resetForTesting(): void {
  _storageReady = null;
  _writeNamespace = null;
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
