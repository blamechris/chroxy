import type { SavedConnection } from './types/connection'
import type { KeyPinDecision } from './key-pinning'

export interface ConnectionIdentityTarget {
  pinnedIdentityKey: string | null
  pairingIdentityKey: string | null
  savedConnection: SavedConnection | null
}

const DEFAULT_PORTS: Record<string, string> = { 'ws:': '80', 'wss:': '443', 'http:': '80', 'https:': '443' }

/**
 * #9486 — canonical form of a daemon endpoint, or null when unparseable.
 * `URL` lowercases scheme and host and drops default ports; an empty path and
 * a trailing slash are treated alike. Path and query stay significant (a token
 * query param identifies a distinct credential), and `ws`/`wss` stay distinct.
 */
export function canonicalDaemonEndpoint(raw: string): string | null {
  try {
    const u = new URL(raw)
    // Userinfo is a credential: never canonicalise it away (fall back to raw equality).
    if (u.username || u.password) return null
    // Lowercased here too: not every URL implementation (React Native's) does it.
    const protocol = u.protocol.toLowerCase()
    const port = u.port === DEFAULT_PORTS[protocol] ? '' : u.port
    const path = u.pathname.replace(/\/+$/, '')
    return `${protocol}//${u.hostname.toLowerCase()}${port ? `:${port}` : ''}${path}${u.search}${u.hash}`
  } catch {
    return null
  }
}

/** The one "same daemon" compare; unparseable input falls back to raw equality. */
export function isSameDaemonEndpoint(a: string, b: string): boolean {
  if (a === b) return true
  const ca = canonicalDaemonEndpoint(a)
  const cb = canonicalDaemonEndpoint(b)
  return ca !== null && cb !== null && ca === cb
}

export function connectionMatchesEndpoint(saved: SavedConnection | null | undefined, url: string): boolean {
  return !!saved && [saved.url, saved.lanUrl, saved.tunnelUrl].some(
    (candidate) => typeof candidate === 'string' && isSameDaemonEndpoint(candidate, url),
  )
}

/** Snapshot the record and trusted pairing identity belonging to this dial. */
export function captureConnectionIdentity(url: string, saved: SavedConnection | null | undefined, pairingIdentityKey: string | null): ConnectionIdentityTarget {
  const record = connectionMatchesEndpoint(saved, url) ? { ...saved! } : null
  return {
    pinnedIdentityKey: pairingIdentityKey ? null : record?.pinnedIdentityKey ?? null,
    pairingIdentityKey,
    savedConnection: record,
  }
}

export function effectiveConnectionIdentity(target: ConnectionIdentityTarget, decision: Exclude<KeyPinDecision, { action: 'refuse' }>): string | null {
  return decision.action === 'connect' ? target.pinnedIdentityKey : decision.identityKey
}

/** Continue the same owned connection using its last verified identity. */
export function reconnectConnectionIdentity(target: ConnectionIdentityTarget, verifiedIdentityKey: string | null | undefined, savedConnection?: SavedConnection | null): ConnectionIdentityTarget {
  return {
    pinnedIdentityKey: verifiedIdentityKey ?? target.pinnedIdentityKey ?? target.pairingIdentityKey,
    pairingIdentityKey: null,
    savedConnection: savedConnection ?? target.savedConnection,
  }
}
