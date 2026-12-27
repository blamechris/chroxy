/**
 * #9938 — the storage namespace of a daemon's cached state: a hash of its
 * verified E2E identity key, or of its canonical endpoint URL for a daemon
 * without one. Pure; only the hash is ever stored, never the URL.
 */
import nacl from 'tweetnacl';
import { decodeUTF8 } from 'tweetnacl-util';

function hashId(input: string): string {
  const digest = nacl.hash(decodeUTF8(input));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

/**
 * Canonical endpoint for a URL namespace: scheme + host lowercased, default port,
 * query, fragment and trailing slash dropped (so `wss://h/`, `wss://H` and
 * `wss://h:443` are one daemon). Only its hash is ever stored.
 */
function canonicalEndpoint(url: string): string {
  const bare = url.trim().split('#')[0].split('?')[0];
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(.*)$/i.exec(bare);
  if (!m) return bare;
  const scheme = m[1].toLowerCase();
  let host = m[2].toLowerCase();
  const defaultPort = ({ ws: '80', wss: '443', http: '80', https: '443' } as Record<string, string>)[scheme];
  if (defaultPort && host.endsWith(`:${defaultPort}`)) host = host.slice(0, -(defaultPort.length + 1));
  return `${scheme}://${host}${m[3].replace(/\/+$/, '')}`;
}

/** The namespace of a daemon with a verified E2E identity key. */
export function namespaceForIdentity(identityKey: string): string {
  return hashId(`id:${identityKey}`);
}

/** The namespace of a daemon without an identity (legacy / plaintext), by endpoint. */
export function namespaceForUrl(url: string): string {
  return hashId(`url:${canonicalEndpoint(url)}`);
}
