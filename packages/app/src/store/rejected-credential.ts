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
import { loadRejectedCredential, persistRejectedCredential, removeRejectedCredentialIf, type RejectedCredentialMarker } from './persistence';
import { noteForgetMarkerWritten, forgetMarkerSettled } from './cache-namespace';

/**
 * Fingerprint of a token: truncated SHA-512, base64. Assumes high-entropy tokens
 * (random API tokens), so the fingerprint cannot practically be brute-forced.
 */
export function tokenFingerprint(token: string): string {
  return encodeBase64(nacl.hash(decodeUTF8(token)).subarray(0, 24));
}

// Fingerprint whose marker is a 'forget' this session: never downgraded to 'blocked'.
let forgetFp: string | null = null;

/** Test hook: forget in-module state a previous test left behind. */
export function _resetRejectedCredentialForTests(): void {
  forgetFp = null;
}

let lastMarkerWrite: Promise<boolean> = Promise.resolve(true);

/** Settles once the latest marker write has landed (order a delete after it). */
export function markerWritten(): Promise<boolean> {
  return lastMarkerWrite;
}

/**
 * Mark `token` rejected in memory and persist the marker. The returned promise
 * settles once the marker is written, so a caller can order it before a delete.
 */
export function markRejectedCredential(token: string, kind: RejectedCredentialMarker['kind'] = 'blocked'): Promise<boolean> {
  const fp = tokenFingerprint(token);
  // A pending/failed forget must not be weakened to a plain block.
  if (kind === 'blocked' && forgetFp === fp) kind = 'forget';
  if (kind === 'forget') forgetFp = fp;
  // #9938 — what the marker-only recovery judges a re-pairing's claim against
  // (taken at the marker's first write; a re-write keeps it).
  if (kind === 'forget') noteForgetMarkerWritten(fp);
  const lifecycle = useConnectionLifecycleStore.getState();
  if (lifecycle.rejectedCredentialToken !== token) lifecycle.setRejectedCredentialToken(token);
  // The dead token must not stay dialable through the live connection details either.
  // wsUrl stays: connect() compares it to detect a different server and reset A's state.
  if (lifecycle.apiToken === token) useConnectionLifecycleStore.setState({ apiToken: null });
  lastMarkerWrite = persistRejectedCredential({ fp, kind });
  return lastMarkerWrite;
}

/**
 * Lift the block for `token` (auth_ok, Try again, manual connect) and drop its marker.
 * Another token's block and marker are left alone.
 */
export function liftRejectedCredential(token: string | null | undefined): void {
  if (!token) return;
  const lifecycle = useConnectionLifecycleStore.getState();
  if (lifecycle.rejectedCredentialToken === token) lifecycle.setRejectedCredentialToken(null);
  const fp = tokenFingerprint(token);
  if (forgetFp === fp) forgetFp = null;
  forgetMarkerSettled(fp);
  void removeRejectedCredentialIf(fp);
}

/** Drop the marker if it belongs to `token` (the credential is gone from storage). */
export function dropRejectedMarkerFor(token: string): Promise<void> {
  return dropRejectedMarkerByFp(tokenFingerprint(token));
}

/** Same, by fingerprint (startup, where only the persisted marker is known). */
export async function dropRejectedMarkerByFp(fp: string): Promise<void> {
  if (forgetFp === fp) forgetFp = null;
  forgetMarkerSettled(fp);
  await removeRejectedCredentialIf(fp);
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
    void persistRejectedCredential({ fp: tokenFingerprint(token), kind: forgetFp === tokenFingerprint(token) ? 'forget' : 'blocked' });
  });
}
