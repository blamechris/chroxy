/**
 * Once-per-device acknowledgement of informational banners (#9594).
 *
 * Banners that only inform (the restore-failure notice, the folder project-settings
 * strip) used to come back on every reconnect and every session switch. An
 * acknowledgement is stored on the device and survives restarts:
 *
 *   - `dismissed`: banner ids the owner closed (restore failures key on session + text,
 *     so a different failure still shows).
 *   - `folders`: per folder, the fingerprint of the trust state that was acknowledged.
 *     The banner stays collapsed only while the fingerprint matches, so a change to the
 *     folder's trust or settings (a new digest or a flipped status) brings it back.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

export const BANNER_ACKS_KEY = 'chroxy_banner_acks';

export interface BannerAcks {
  dismissed: Record<string, true>;
  folders: Record<string, string>;
}

const EMPTY: BannerAcks = { dismissed: {}, folders: {} };

let current: BannerAcks = EMPTY;
let loaded: Promise<void> | null = null;
let loadDone = false;
const listeners = new Set<() => void>();
const clearedBeforeLoad = new Set<string>();
const MAX_DISMISSED = 100;

/** Keep the newest entries so the stored set cannot grow without bound. */
function capDismissed(d: Record<string, true>): Record<string, true> {
  const keys = Object.keys(d);
  return keys.length <= MAX_DISMISSED ? d : Object.fromEntries(keys.slice(-MAX_DISMISSED).map((k) => [k, true as const]));
}

function emit() {
  listeners.forEach((l) => l());
}

function parse(raw: string | null): BannerAcks {
  if (!raw) return EMPTY;
  try {
    const v = JSON.parse(raw) as Partial<BannerAcks> | null;
    const dismissed: Record<string, true> = {};
    const folders: Record<string, string> = {};
    if (v && typeof v.dismissed === 'object' && v.dismissed) {
      for (const [k, val] of Object.entries(v.dismissed)) if (val === true) dismissed[k] = true;
    }
    if (v && typeof v.folders === 'object' && v.folders) {
      for (const [k, val] of Object.entries(v.folders)) if (typeof val === 'string') folders[k] = val;
    }
    return { dismissed, folders };
  } catch {
    return EMPTY;
  }
}

async function save(): Promise<void> {
  // Writing before the stored copy is merged would overwrite it.
  if (!loadDone) await loadBannerAcks();
  try {
    await AsyncStorage.setItem(BANNER_ACKS_KEY, JSON.stringify(current));
  } catch {
    // Not persisted: the acknowledgement still holds for this run.
  }
}

/** Read the stored acknowledgements once per run (also the test reset hook when `force`). */
export function loadBannerAcks(force = false): Promise<void> {
  if (!loaded || force) {
    loaded = AsyncStorage.getItem(BANNER_ACKS_KEY)
      .then((raw) => {
        // Acks made before the read finished win over the stored copy.
        const stored = parse(raw);
        current = {
          dismissed: capDismissed({ ...stored.dismissed, ...current.dismissed }),
          // Acks and clears made before the read finished win over the stored copy.
          folders: Object.fromEntries(
            Object.entries({ ...stored.folders, ...current.folders }).filter(([k]) => !clearedBeforeLoad.has(k)),
          ),
        };
        loadDone = true;
        clearedBeforeLoad.clear();
        emit();
      })
      .catch(() => {});
  }
  return loaded;
}

export function getBannerAcks(): BannerAcks {
  return current;
}

export function dismissBanner(id: string): void {
  if (current.dismissed[id]) return;
  current = { ...current, dismissed: capDismissed({ ...current.dismissed, [id]: true }) };
  emit();
  void save();
}

export function acknowledgeFolderTrust(folderKey: string, fingerprint: string): void {
  if (current.folders[folderKey] === fingerprint) return;
  current = { ...current, folders: { ...current.folders, [folderKey]: fingerprint } };
  emit();
  void save();
}

/** Bring the full strip back for a folder (the owner tapped the status-row icon on a trusted folder). */
export function clearFolderTrustAck(folderKey: string): void {
  if (!loadDone) clearedBeforeLoad.add(folderKey);
  if (!(folderKey in current.folders)) {
    if (!loadDone) void save();
    return;
  }
  const { [folderKey]: _gone, ...rest } = current.folders;
  current = { ...current, folders: rest };
  emit();
  void save();
}

/** Test hook: forget everything in memory (storage is the caller's to clear). */
export function resetBannerAcksForTests(): void {
  current = EMPTY;
  loaded = null;
  loadDone = false;
  clearedBeforeLoad.clear();
  emit();
}

/**
 * What an acknowledgement of this trust state is bound to: a new digest or status voids it, and
 * so does a worktree's new way of being (not) trusted: how it is trusted, which main folder, why it
 * is not, or a new copy digest. A state from an older daemon carries none of these and gives the
 * same text as before, so acknowledgements made against it still hold.
 */
export function folderTrustFingerprint(
  entry: {
    status?: string
    digest?: string | null
    appliesFrom?: string
    launchedWithProject?: boolean
    via?: string
    copyOf?: string
    copyDigest?: string
    copyMismatch?: { reason?: string }
  } | null | undefined,
): string {
  const base = [entry?.status ?? '', entry?.digest ?? '', entry?.appliesFrom ?? '', entry?.launchedWithProject === true ? 'live' : ''].join(':');
  const copy = [entry?.via ?? '', entry?.copyOf ?? '', entry?.copyMismatch?.reason ?? '', entry?.copyDigest ?? ''];
  return copy.some(Boolean) ? `${base}:copy:${copy.join(':')}` : base;
}

export function isFolderTrustAcknowledged(
  acks: BannerAcks,
  folderKey: string | null | undefined,
  fingerprint: string,
): boolean {
  return !!folderKey && acks.folders[folderKey] === fingerprint;
}

/**
 * #9907: this device acknowledged the folder before, in a different trust state. A trusted
 * folder shows its strip only then (or right after the owner trusts it); a folder never
 * acknowledged here is not "changed".
 */
export function isFolderTrustChanged(
  acks: BannerAcks,
  folderKey: string | null | undefined,
  fingerprint: string,
): boolean {
  return !!folderKey && Object.prototype.hasOwnProperty.call(acks.folders, folderKey) && acks.folders[folderKey] !== fingerprint;
}

/** Restore failures are the only server errors acknowledged once per device. */
export function restoreFailureAckKey(err: { message: string; sessionId?: string }): string | null {
  return err.message.startsWith('Failed to restore ') ? `restore-failed:${err.sessionId ?? ''}:${err.message}` : null;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** Live view of the acknowledgements; triggers the one-time load. */
export function useBannerAcks(): BannerAcks {
  void loadBannerAcks();
  return useSyncExternalStore(subscribe, getBannerAcks, getBannerAcks);
}
