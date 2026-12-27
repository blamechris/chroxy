/**
 * #9938 — the storage namespace of a daemon's cached state: a hash of its
 * verified E2E identity key, or of its canonical endpoint URL for a daemon
 * without one. Pure; only the hash is ever stored, never the URL.
 */
import nacl from 'tweetnacl';
import { decodeUTF8 } from 'tweetnacl-util';
import { canonicalDaemonEndpoint } from '@chroxy/store-core';

function hashId(input: string): string {
  const digest = nacl.hash(decodeUTF8(input));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

/** The namespace of a daemon with a verified E2E identity key. */
export function namespaceForIdentity(identityKey: string): string {
  return hashId(`id:${identityKey}`);
}

/**
 * The namespace of a daemon without an identity (legacy / plaintext), by endpoint.
 * Two URLs share it exactly when `connectionMatchesEndpoint` takes them for the
 * same daemon: the same canonical form (path, query and fragment significant), or
 * for an unparseable URL the same raw string.
 */
export function namespaceForUrl(url: string): string {
  return hashId(`url:${canonicalDaemonEndpoint(url) ?? url}`);
}
