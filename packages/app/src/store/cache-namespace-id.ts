/**
 * #9938 — the storage namespace id of a daemon's cached state: a hash of its
 * verified E2E identity key, or for a daemon without one a random id generated
 * for its saved connection record (so another legacy daemon later reached at the
 * same URL never inherits it). Pure apart from the random source; only ids are
 * ever stored, never a URL or key.
 */
import nacl from 'tweetnacl';
import { decodeUTF8 } from 'tweetnacl-util';
// Side-effect import: wires the platform PRNG into tweetnacl (initPRNG), so
// randomBytes works whatever imported this module first.
import '../utils/crypto';

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < 12; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

/** The namespace of a daemon with a verified E2E identity key. */
export function namespaceForIdentity(identityKey: string): string {
  return toHex(nacl.hash(decodeUTF8(`id:${identityKey}`)));
}

/** A fresh namespace for a new record of a daemon without an identity. */
export function randomCacheNamespace(): string {
  return toHex(nacl.randomBytes(12));
}
