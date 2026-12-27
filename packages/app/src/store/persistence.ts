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
 * verified identity key, or for a daemon without one a random id kept on its
 * saved connection record. Writes
 * go to the namespace set by `setPersistNamespace()` when they are scheduled, and
 * are dropped while none is set (a dial whose daemon is not verified yet). Loads
 * name the namespace explicitly. A namespace is never relabelled or shared, so a
 * wipe, a failed wipe or a slow wipe of one daemon's data cannot touch or expose
 * another's. Only the view mode and the rejected-credential marker are global.
 *
 * Namespace lifecycle (retention passes and deletions: Forget, eviction, Clear
 * Session History) runs on one serial queue, and every write waits for the queue
 * before it lands, so a deletion queued before a write can never remove it. A
 * deletion bumps the namespace's epoch at once; a write scheduled before that
 * bump is dropped instead of recreating what was deleted.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ChatMessage, SessionInfo } from './types';
import { encryptForStorage, decryptForStorage } from './persist-crypto';
import { namespaceForIdentity } from './cache-namespace-id';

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

/** Per-namespace deletion counter; a write scheduled under an older value is void. */
const _nsEpochs = new Map<string, number>();

function nsEpoch(ns: string): number {
  return _nsEpochs.get(ns) ?? 0;
}

/** The one serial queue for namespace lifecycle (retention passes and deletions). */
let _lifecycleTail: Promise<unknown> = Promise.resolve();

function runSerial<T>(op: () => Promise<T>): Promise<T> {
  const run = _lifecycleTail.then(op, op);
  _lifecycleTail = run.catch(() => {});
  return run;
}

/** Resolves once every lifecycle operation queued so far has finished. */
function cacheLifecycleIdle(): Promise<void> {
  return _lifecycleTail.then(() => {}, () => {});
}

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
  /** Schedule `fn`, a write to namespace `ns` (replaces any save still waiting). */
  schedule: (fn: () => Promise<void>, ns: string) => void;
  cancel: () => void;
  /** Cancel the waiting save only when it writes to `ns`. */
  cancelFor: (ns: string) => void;
}

// #9938 — bumped by every wipe; a save that was scheduled (or already in flight
// past its timer) before the wipe must not write once the wipe has happened.
let _wipeEpoch = 0;

/**
 * Create an independent debounced persister with its own timer. `onIdle` runs
 * after a flush that left nothing waiting.
 */
function createDebouncedPersist(delayMs: number, onIdle?: () => void): DebouncedPersister {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: (() => Promise<void>) | null = null;
  let pendingNs: string | null = null;

  const cancel = (): void => {
    if (timer) { clearTimeout(timer); timer = null; }
    pending = null;
    pendingNs = null;
  };

  return {
    schedule(fn: () => Promise<void>, ns: string): void {
      pending = fn;
      pendingNs = ns;
      if (timer) return;
      timer = setTimeout(async () => {
        timer = null;
        const save = pending;
        pending = null;
        pendingNs = null;
        if (save) {
          try {
            await save();
          } catch (err) {
            console.warn('[persist] Debounced save failed:', err);
          }
        }
        if (!timer && !pending) onIdle?.();
      }, delayMs);
    },
    cancel,
    cancelFor(ns: string): void {
      if (pendingNs === ns) cancel();
    },
  };
}

/** Where a write goes, and the epochs it was scheduled under. */
interface WriteTicket {
  ns: string;
  wipe: number;
  nsEpoch: number;
}

/** A ticket for the current write namespace, or null when writes are dropped. */
function writeTicket(): WriteTicket | null {
  const ns = _writeNamespace;
  return ns ? { ns, wipe: _wipeEpoch, nsEpoch: nsEpoch(ns) } : null;
}

/**
 * Wait until a write may land: after the storage upgrade and after every queued
 * lifecycle operation. False when its namespace (or everything) was deleted since
 * it was scheduled. The caller issues its write synchronously after a true.
 */
async function writeMayLand(t: WriteTicket): Promise<boolean> {
  await prepareCacheStorage();
  await cacheLifecycleIdle();
  return t.wipe === _wipeEpoch && t.nsEpoch === nsEpoch(t.ns);
}

// Separate debounce instances per namespace and data stream — prevents
// cross-clobbering, including one daemon's pending save replacing another's.
const _persisters: Record<string, DebouncedPersister> = {};

/** Get or create the debouncer of one data stream of namespace `ns`. */
function persisterFor(ns: string, stream: string, delayMs: number): DebouncedPersister {
  const key = `${ns}:${stream}`;
  if (!_persisters[key]) {
    // Pruned once flushed with nothing waiting: the map does not grow per daemon and session.
    const persister = createDebouncedPersist(delayMs, () => {
      if (_persisters[key] === persister) delete _persisters[key];
    });
    _persisters[key] = persister;
  }
  return _persisters[key];
}

/** Per-session message debouncer (session ids are per daemon, so per namespace too). */
function getMessagePersister(ns: string, sessionId: string): DebouncedPersister {
  return persisterFor(ns, `messages_${sessionId}`, 500);
}

/** Cancel the waiting writes to namespace `ns` only. */
function cancelPendingPersistsFor(ns: string): void {
  for (const persister of Object.values(_persisters)) persister.cancelFor(ns);
}

// ---------------------------------------------------------------------------
// Save helpers
// ---------------------------------------------------------------------------

/** Persist messages for a specific session (per-session debounce to prevent cross-clobbering) */
export function persistSessionMessages(sessionId: string, messages: ChatMessage[]): void {
  const t = writeTicket();
  if (!t) return;
  getMessagePersister(t.ns, sessionId).schedule(async () => {
    // Keep only the last N messages, strip large base64 data
    const trimmed = messages.slice(-MAX_MESSAGES).map(stripLargeData);
    // Encrypt at rest — message bodies can echo secrets (#5644).
    const blob = await encryptForStorage(JSON.stringify(trimmed));
    if (!(await writeMayLand(t))) return;
    await AsyncStorage.setItem(sessionMessagesKey(t.ns, sessionId), blob);
  }, t.ns);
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
  const t = writeTicket();
  if (!t) return;
  try {
    if (!(await writeMayLand(t))) return;
    if (value) {
      await AsyncStorage.setItem(nsKey(t.ns, field), value);
    } else {
      await AsyncStorage.removeItem(nsKey(t.ns, field));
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
  const t = writeTicket();
  if (!t) return;
  persisterFor(t.ns, FIELD_TERMINAL_BUFFER, 1000).schedule(async () => {
    const trimmed = buffer.length > MAX_TERMINAL_SIZE
      ? buffer.slice(-MAX_TERMINAL_SIZE)
      : buffer;
    // Encrypt at rest — terminal output can echo secrets (#5644).
    const blob = await encryptForStorage(trimmed);
    if (!(await writeMayLand(t))) return;
    await AsyncStorage.setItem(nsKey(t.ns, FIELD_TERMINAL_BUFFER), blob);
  }, t.ns);
}

/** Persist the session list (debounced) */
export function persistSessionList(sessions: SessionInfo[]): void {
  const t = writeTicket();
  if (!t) return;
  persisterFor(t.ns, FIELD_SESSION_LIST, 500).schedule(async () => {
    // Encrypt at rest — session metadata carries cwd / names (#5644).
    const blob = await encryptForStorage(JSON.stringify(sessions));
    if (!(await writeMayLand(t))) return;
    await AsyncStorage.setItem(nsKey(t.ns, FIELD_SESSION_LIST), blob);
  }, t.ns);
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
  for (const persister of Object.values(_persisters)) persister.cancel();
}

/**
 * Clear all persisted session data, every daemon's (e.g., on "Clear Session History").
 * #9600: the rejected-credential marker is not session history; it outlives this wipe.
 * Writes scheduled before the call are void at once; the removal runs in the
 * lifecycle queue.
 */
export function clearPersistedState(): Promise<void> {
  cancelPendingPersists();
  return runSerial(async () => {
    try {
      const allKeys = await AsyncStorage.getAllKeys();
      const persistKeys = allKeys.filter(k => k.startsWith(KEY_PREFIX) && k !== KEY_REJECTED_CREDENTIAL);
      if (persistKeys.length > 0) {
        await AsyncStorage.multiRemove(persistKeys);
      }
    } catch {
      // Storage not available
    }
  });
}

/** Void every write to `ns` scheduled so far: the waiting ones and any in flight. */
function voidWritesTo(ns: string): void {
  _nsEpochs.set(ns, nsEpoch(ns) + 1);
  cancelPendingPersistsFor(ns);
}

/** Remove `ns`'s keys now (inside a lifecycle slot). False when storage refused. */
async function removeNamespaceKeys(ns: string): Promise<boolean> {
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
 * Delete one daemon's namespace (Forget). Writes to it scheduled before the call
 * are void at once, and only those: another daemon's pending writes stay. The
 * removal runs in the lifecycle queue, and writes scheduled after the call wait
 * for it, so a re-pairing of the same daemon keeps what it writes. Touches no
 * other key. Resolves false when storage refused (that daemon's data is left,
 * and nothing else reads it).
 */
export function deleteCacheNamespace(ns: string): Promise<boolean> {
  voidWritesTo(ns);
  return runSerial(() => removeNamespaceKeys(ns));
}

// ---------------------------------------------------------------------------
// Pending Forget cache deletions (#9938)
// ---------------------------------------------------------------------------

/**
 * The cache namespaces a Forget is deleting: written before the credential wipe
 * and removed once the namespace is gone, so a kill in between is finished at the
 * next start (the record that named the namespace may already be gone). `fp`, the
 * forgotten credential's fingerprint (as the rejected-credential marker keeps it,
 * never the token), is present only until the credential wipe is confirmed: a
 * start that finds it and a saved record with that credential and namespace
 * finishes the whole Forget. Kept apart from the rejected-credential marker,
 * which a user Forget never writes (#9600).
 */
const KEY_PENDING_FORGET = `${KEY_PREFIX}pending_forget`;

export interface PendingForget {
  ns: string;
  /** Fingerprint of the forgotten credential while its wipe is unconfirmed. */
  fp?: string;
}

let pendingForgetChain: Promise<unknown> = Promise.resolve();
function withPendingForgetChain<T>(fn: () => Promise<T>): Promise<T> {
  const run = pendingForgetChain.then(fn, fn);
  pendingForgetChain = run.catch(() => undefined);
  return run;
}

async function readPendingForgets(): Promise<PendingForget[]> {
  try {
    const parsed: unknown = JSON.parse((await AsyncStorage.getItem(KEY_PENDING_FORGET)) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => typeof p?.ns === 'string' && /^[0-9a-f]{24}$/.test(p.ns))
      .map((p) => (typeof p.fp === 'string' && p.fp ? { ns: p.ns as string, fp: p.fp as string } : { ns: p.ns as string }));
  } catch {
    return [];
  }
}

async function writePendingForgets(list: PendingForget[]): Promise<boolean> {
  try {
    if (list.length > 0) await AsyncStorage.setItem(KEY_PENDING_FORGET, JSON.stringify(list));
    else await AsyncStorage.removeItem(KEY_PENDING_FORGET);
    return true;
  } catch {
    return false;
  }
}

/**
 * Record that a Forget is about to delete namespace `ns`; `fp` is the forgotten
 * credential's fingerprint (null when none). False when storage refused.
 */
export function recordPendingForget(ns: string, fp: string | null): Promise<boolean> {
  return withPendingForgetChain(async () => {
    const list = (await readPendingForgets()).filter((p) => p.ns !== ns);
    return writePendingForgets([...list, fp ? { ns, fp } : { ns }]);
  });
}

/**
 * The credential is no longer the Forget's to wipe (wiped, or a re-pairing now
 * owns the namespace): keep only the cache deletion pending.
 */
export function disarmPendingForget(ns: string): Promise<boolean> {
  return withPendingForgetChain(async () => {
    const list = await readPendingForgets();
    if (!list.some((p) => p.ns === ns && p.fp)) return true;
    return writePendingForgets(list.map((p) => (p.ns === ns ? { ns } : p)));
  });
}

/** The deletion of namespace `ns` is done: drop its record. */
export function clearPendingForget(ns: string): Promise<boolean> {
  return withPendingForgetChain(async () => {
    const list = await readPendingForgets();
    if (!list.some((p) => p.ns === ns)) return true;
    return writePendingForgets(list.filter((p) => p.ns !== ns));
  });
}

export function loadPendingForgets(): Promise<PendingForget[]> {
  return withPendingForgetChain(readPendingForgets);
}

async function isPendingForget(ns: string): Promise<boolean> {
  return (await loadPendingForgets()).some((p) => p.ns === ns);
}

/** Void every write to `ns` scheduled so far (a Forget starting). */
export function voidCacheWritesTo(ns: string): void {
  voidWritesTo(ns);
}

/**
 * A daemon is entering namespace `ns` (it is about to write there). If a Forget of
 * `ns` is still pending, its deletion is finished first, in the lifecycle queue:
 * every write of this entry waits for the queue, so the re-pairing sees none of
 * the forgotten data and nothing it writes is deleted afterwards. The credential
 * part is disarmed at once: the namespace is a live record's now. A refused
 * removal leaves the cache deletion pending for the next start.
 */
export function finishPendingForgetOnEntry(ns: string): void {
  // A Forget of `ns` begun after this entry voids it: that Forget deletes on its own.
  const epoch = nsEpoch(ns);
  void disarmPendingForget(ns);
  void runSerial(async () => {
    try {
      await prepareCacheStorage();
      if (nsEpoch(ns) !== epoch || !(await isPendingForget(ns))) return;
      if (nsEpoch(ns) !== epoch) return;
      if (await removeNamespaceKeys(ns)) await clearPendingForget(ns);
    } catch {
      // retried at the next start
    }
  });
}

/**
 * Startup recovery of an interrupted Forget: delete namespace `ns`, in the
 * lifecycle queue. Skipped (false) when it is no longer pending, is the write
 * namespace (a re-entry, which finishes it itself), or `skip()` says so (a Forget
 * of it is in flight). Resolves true once deleted, false otherwise.
 */
export function finishForgottenNamespace(ns: string, skip: () => boolean): Promise<boolean> {
  return runSerial(async () => {
    try {
      await prepareCacheStorage();
      if (ns === _writeNamespace || skip() || !(await isPendingForget(ns))) return false;
      if (ns === _writeNamespace || skip()) return false;
      return await removeNamespaceKeys(ns);
    } catch {
      return false;
    }
  });
}

/**
 * Mark `ns` as just used and keep at most MAX_CACHE_NAMESPACES namespaces on
 * disk: `ns` plus the most recently used others; the oldest are deleted. Runs in
 * the lifecycle queue: the ranking is read inside its slot, and a namespace that
 * is in use when its deletion is due (the write namespace, or one `inUse` names,
 * read at that moment) is kept. A pass for a namespace deleted after it was
 * queued does nothing.
 */
export function touchCacheNamespace(ns: string, inUse: () => ReadonlyArray<string | null> = () => []): Promise<void> {
  const scheduled: WriteTicket = { ns, wipe: _wipeEpoch, nsEpoch: nsEpoch(ns) };
  const isInUse = (id: string) => id === _writeNamespace || inUse().includes(id);
  return runSerial(async () => {
    try {
      await prepareCacheStorage();
      if (scheduled.wipe !== _wipeEpoch || scheduled.nsEpoch !== nsEpoch(ns)) return;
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
      for (const { id } of ranked.slice(MAX_CACHE_NAMESPACES - 1)) {
        const prefix = nsPrefix(id);
        const victimKeys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(prefix));
        // Live check right before the removal: the daemon may have come back meanwhile.
        if (isInUse(id)) continue;
        voidWritesTo(id);
        if (victimKeys.length > 0) await AsyncStorage.multiRemove(victimKeys);
      }
    } catch {
      // Storage not available: retried on the next connect
    }
  });
}

/**
 * Parse the unreleased owner record into the namespace it named, or null. Only
 * an identity owner names one: a URL-only owner's data cannot be tied to a
 * per-record namespace (a URL does not identify a daemon), so it is discarded.
 */
function legacyOwnerNamespace(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.identityKey === 'string' && parsed.identityKey) return namespaceForIdentity(parsed.identityKey);
  } catch {
    // corrupt
  }
  return null;
}

/**
 * One-time upgrade from the shared, un-namespaced cache. Its data moves into the
 * identity namespace a readable owner record names (unreleased #9938 builds wrote one);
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
  _lifecycleTail = Promise.resolve();
  for (const persister of Object.values(_persisters)) {
    persister.cancel();
  }
  // Clear the map so tests start fresh
  for (const key of Object.keys(_persisters)) {
    delete _persisters[key];
  }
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
