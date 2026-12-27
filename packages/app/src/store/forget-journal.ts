/**
 * #9938 — the pending-Forget journal: the cache namespaces a Forget still has to
 * delete. It lives in SecureStore, next to the credential it is about: a Forget
 * writes its entry in its own lifecycle step before the credential wipe (and does
 * not wipe if the entry cannot be written), and the entry goes only once the
 * namespace is gone, so a kill in between is finished by the next start.
 *
 * An entry is a namespace id plus, while the credential wipe is unconfirmed, the
 * forgotten credential's fingerprint (`fp`, as the rejected-credential marker keeps
 * it; never the token). One key, a bounded list.
 *
 * Every function here is a raw storage access: call it only inside a lifecycle
 * step (persistence `runLifecycleStep`), so journal reads and writes never
 * interleave with each other or with the record and namespace mutations they
 * describe.
 */
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY_FORGET_JOURNAL = 'chroxy_pending_forget';
/** Where development builds of #9938 kept the journal (AsyncStorage); moved once. */
const KEY_LEGACY_FORGET_JOURNAL = 'chroxy_persist_pending_forget';

/** Entries kept; the oldest go first. Entries are cleared as soon as their deletion lands. */
export const MAX_FORGET_JOURNAL_ENTRIES = 8;

export interface ForgetJournalEntry {
  ns: string;
  /** Fingerprint of the forgotten credential while its wipe is unconfirmed. */
  fp?: string;
}

function parseEntries(raw: string | null): ForgetJournalEntry[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((e) => typeof e?.ns === 'string' && /^[0-9a-f]{24}$/.test(e.ns))
    .map((e) => (typeof e.fp === 'string' && e.fp ? { ns: e.ns as string, fp: e.fp as string } : { ns: e.ns as string }));
}

/** The journal. Rejects when storage refused the read. */
export async function readForgetJournalNow(): Promise<ForgetJournalEntry[]> {
  return parseEntries(await SecureStore.getItemAsync(KEY_FORGET_JOURNAL));
}

/** Replace the journal (bounded). Rejects when storage refused the write. */
export async function writeForgetJournalNow(entries: ForgetJournalEntry[]): Promise<void> {
  const kept = entries.slice(-MAX_FORGET_JOURNAL_ENTRIES);
  if (kept.length > 0) await SecureStore.setItemAsync(KEY_FORGET_JOURNAL, JSON.stringify(kept));
  else await SecureStore.deleteItemAsync(KEY_FORGET_JOURNAL);
}

/** Add (or re-arm) the entry for `ns`. Rejects when storage refused. */
export async function recordForgetNow(ns: string, fp: string | null): Promise<void> {
  const entries = (await readForgetJournalNow()).filter((e) => e.ns !== ns);
  await writeForgetJournalNow([...entries, fp ? { ns, fp } : { ns }]);
}

/** The credential is no longer the entry's to wipe: keep only the cache deletion. */
export async function disarmForgetNow(ns: string): Promise<void> {
  const entries = await readForgetJournalNow();
  if (!entries.some((e) => e.ns === ns && e.fp)) return;
  await writeForgetJournalNow(entries.map((e) => (e.ns === ns ? { ns } : e)));
}

/** The deletion of `ns` landed: drop its entry. */
export async function clearForgetNow(ns: string): Promise<void> {
  const entries = await readForgetJournalNow();
  if (!entries.some((e) => e.ns === ns)) return;
  await writeForgetJournalNow(entries.filter((e) => e.ns !== ns));
}

/**
 * Move entries a development build left in AsyncStorage into the journal, once.
 * The old key is removed only after the journal accepted them. Never rejects.
 */
export async function adoptLegacyForgetJournalNow(): Promise<void> {
  try {
    const legacy = parseEntries(await AsyncStorage.getItem(KEY_LEGACY_FORGET_JOURNAL));
    if (legacy.length > 0) {
      const current = await readForgetJournalNow();
      const merged = [...current.filter((e) => !legacy.some((l) => l.ns === e.ns)), ...legacy];
      await writeForgetJournalNow(merged);
    }
    await AsyncStorage.removeItem(KEY_LEGACY_FORGET_JOURNAL);
  } catch {
    // retried at the next start
  }
}
