/**
 * #9600 — persist the "server rejected this credential" block so it survives a
 * restart. The in-memory `rejectedCredentialToken` is the source of truth for
 * dialing; a fingerprint-only marker in AsyncStorage mirrors it. The marker is
 * written whenever a token is blocked but removed ONLY by an explicit lift
 * (auth_ok, Try again, manual connect) or once the saved record is really gone:
 * it must never disappear before the credential does.
 */
import { Alert } from 'react-native';
import nacl from 'tweetnacl';
import { decodeUTF8, encodeBase64 } from 'tweetnacl-util';
import { useConnectionLifecycleStore } from './connection-lifecycle';
import { loadRejectedCredential, persistRejectedCredential, type RejectedCredentialMarker } from './persistence';

/**
 * Fingerprint of a token: truncated SHA-512, base64. Assumes high-entropy tokens
 * (random API tokens), so the fingerprint cannot practically be brute-forced.
 */
export function tokenFingerprint(token: string): string {
  return encodeBase64(nacl.hash(decodeUTF8(token)).subarray(0, 24));
}

// Kind written with the marker; set by markRejectedCredential, kept across a
// null/restore round trip (clearSavedConnection) so a restore keeps its kind.
let rejectedKind: RejectedCredentialMarker['kind'] = 'blocked';

/**
 * Mark `token` rejected in memory and persist the marker. The returned promise
 * settles once the marker is written, so a caller can order it before a delete.
 */
export function markRejectedCredential(token: string, kind: RejectedCredentialMarker['kind'] = 'blocked'): Promise<void> {
  rejectedKind = kind;
  const lifecycle = useConnectionLifecycleStore.getState();
  if (lifecycle.rejectedCredentialToken !== token) lifecycle.setRejectedCredentialToken(token);
  lastMarkerWrite = persistRejectedCredential({ fp: tokenFingerprint(token), kind });
  return lastMarkerWrite;
}

let lastMarkerWrite: Promise<void> = Promise.resolve();

/** Settles once the latest marker write has landed (order a delete after it). */
export function markerWritten(): Promise<void> {
  return lastMarkerWrite;
}

/** Lift the block (auth_ok, Try again, manual connect) and drop its marker. */
export function liftRejectedCredential(): void {
  useConnectionLifecycleStore.getState().setRejectedCredentialToken(null);
  void persistRejectedCredential(null);
}

/** Drop the marker if it belongs to `token` (the credential is gone from storage). */
export async function dropRejectedMarkerFor(token: string): Promise<void> {
  const marker = await loadRejectedCredential();
  if (marker && marker.fp === tokenFingerprint(token)) await persistRejectedCredential(null);
}

/** True if `token` is blocked in memory or by the persisted marker. */
export async function isCredentialRejected(token: string): Promise<boolean> {
  if (useConnectionLifecycleStore.getState().rejectedCredentialToken === token) return true;
  const marker = await loadRejectedCredential();
  return !!marker && marker.fp === tokenFingerprint(token);
}

/** Run a forget; on failure tell the user instead of leaving an unhandled rejection. */
export async function forgetWithFailureAlert(forget: () => Promise<void>): Promise<boolean> {
  try {
    await forget();
    return true;
  } catch {
    Alert.alert('Could not remove', "Couldn't remove the saved connection. Try again.");
    return false;
  }
}

let installed = false;

/** Mirror a newly blocked token into storage. Call once at startup. */
export function installRejectedCredentialPersistence(): void {
  if (installed) return;
  installed = true;
  useConnectionLifecycleStore.subscribe((state, prev) => {
    const token = state.rejectedCredentialToken;
    if (!token || token === prev.rejectedCredentialToken) return;
    void persistRejectedCredential({ fp: tokenFingerprint(token), kind: rejectedKind });
  });
}
