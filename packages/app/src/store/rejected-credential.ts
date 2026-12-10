/**
 * #9600 — persist the "server rejected this credential" block so it survives a
 * restart. The in-memory `rejectedCredentialToken` is the source of truth; every
 * change to it is mirrored into a fingerprint-only marker in AsyncStorage.
 */
import nacl from 'tweetnacl';
import { decodeUTF8, encodeBase64 } from 'tweetnacl-util';
import { useConnectionLifecycleStore } from './connection-lifecycle';
import { persistRejectedCredential, type RejectedCredentialMarker } from './persistence';

/** Fingerprint of a token: truncated SHA-512, base64. Never reversible to the token. */
export function tokenFingerprint(token: string): string {
  return encodeBase64(nacl.hash(decodeUTF8(token)).subarray(0, 24));
}

// Kind written with the marker; set by markRejectedCredential, kept across a
// null/restore round trip (clearSavedConnection) so a restore keeps its kind.
let rejectedKind: RejectedCredentialMarker['kind'] = 'blocked';

/** Mark `token` rejected in memory and (via the subscription below) in storage. */
export function markRejectedCredential(token: string, kind: RejectedCredentialMarker['kind'] = 'blocked'): void {
  const lifecycle = useConnectionLifecycleStore.getState();
  const kindChanged = rejectedKind !== kind;
  rejectedKind = kind;
  if (lifecycle.rejectedCredentialToken === token) {
    if (kindChanged) void persistRejectedCredential({ fp: tokenFingerprint(token), kind });
  } else {
    lifecycle.setRejectedCredentialToken(token);
  }
}

let installed = false;

/** Mirror every change of `rejectedCredentialToken` into storage. Call once at startup. */
export function installRejectedCredentialPersistence(): void {
  if (installed) return;
  installed = true;
  useConnectionLifecycleStore.subscribe((state, prev) => {
    if (state.rejectedCredentialToken === prev.rejectedCredentialToken) return;
    const token = state.rejectedCredentialToken;
    void persistRejectedCredential(token ? { fp: tokenFingerprint(token), kind: rejectedKind } : null);
  });
}
