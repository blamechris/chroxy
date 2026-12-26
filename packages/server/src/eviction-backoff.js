/**
 * #9924 — remember which devices were recently evicted for backpressure, so the
 * next connect from one of them gets a reduced bootstrap instead of the same
 * burst that evicted it (a phone on a slow tunnel was closed with code 4008
 * about a second after every reconnect, in a loop).
 *
 * In memory only, keyed by WHO connected and from which device
 * (`evictionBackoffKey`): the credential class (the primary token, one pairing
 * credential, one principal) plus the device id the client reported at auth. A
 * device id is client-chosen, so keying on it alone would let one credential
 * degrade another credential's bootstrap by reporting its device id; for the
 * same reason a client whose credential cannot be told apart from others' gets
 * no key at all. No new
 * persistent state, and nothing here can make a connection fail. A strike
 * expires `decayMs` after the key's latest eviction, so a device that stays
 * connected (or stays away) returns to the full bootstrap on its own. The map is
 * capped; the least recently evicted key is forgotten first.
 */
import { createHash } from 'node:crypto'

const DEFAULT_DECAY_MS = 10 * 60 * 1000
const DEFAULT_MAX_DEVICES = 256
const MAX_DEVICE_ID_LENGTH = 256
// Identity prefix + separator + device id.
const MAX_KEY_LENGTH = MAX_DEVICE_ID_LENGTH + 64

function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
}

/**
 * The backoff key for an authenticated client: its credential class and device
 * id, or null (nothing is recorded or reduced) when it reported no usable device
 * id or has not authenticated. Secrets are hashed, never stored.
 *
 * @param {{ authenticated?: boolean, deviceInfo?: { deviceId?: unknown } | null, principal?: { principalId?: unknown } | null, pairingCredential?: unknown, isPrimaryToken?: boolean } | null | undefined} client
 * @returns {string|null}
 */
export function evictionBackoffKey(client) {
  if (!client || client.authenticated !== true) return null
  const deviceId = client.deviceInfo?.deviceId
  if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > MAX_DEVICE_ID_LENGTH) return null
  let identity
  if (client.principal && client.principal.principalId != null) {
    identity = `principal:${digest(client.principal.principalId)}`
  } else if (typeof client.pairingCredential === 'string' && client.pairingCredential.length > 0) {
    identity = `pairing:${digest(client.pairingCredential)}`
  } else if (client.isPrimaryToken === true) {
    identity = 'primary'
  } else {
    // R11: no credential this server can tell apart (the auth-disabled or
    // loopback-bypass paths). A shared 'other' class would let any such client
    // degrade another's bootstrap by reporting its device id, so nothing is
    // recorded or reduced for it.
    return null
  }
  return `${identity}|${deviceId}`
}

export class EvictionBackoff {
  /**
   * @param {{ decayMs?: number, maxDevices?: number, now?: () => number }} [opts]
   */
  constructor({ decayMs = DEFAULT_DECAY_MS, maxDevices = DEFAULT_MAX_DEVICES, now = Date.now } = {}) {
    this._decayMs = decayMs
    this._maxDevices = maxDevices
    this._now = now
    /** @type {Map<string, { strikes: number, lastAt: number }>} */
    this._devices = new Map()
  }

  _key(key) {
    return typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH
      ? key
      : null
  }

  /**
   * Record one backpressure eviction under `key` (see `evictionBackoffKey`).
   * Returns the key's strike count after it, or 0 when there is no usable key
   * (nothing is recorded).
   */
  recordEviction(key) {
    const k = this._key(key)
    if (k === null) return 0
    const now = this._now()
    const prior = this.strikes(k)
    this._devices.delete(k)
    this._devices.set(k, { strikes: prior + 1, lastAt: now })
    while (this._devices.size > this._maxDevices) {
      const oldest = this._devices.keys().next().value
      if (oldest === undefined) break
      this._devices.delete(oldest)
    }
    return prior + 1
  }

  /** Current (undecayed) strike count for `key`; 0 for none or expired. */
  strikes(key) {
    const k = this._key(key)
    if (k === null) return 0
    const entry = this._devices.get(k)
    if (!entry) return 0
    if (this._now() - entry.lastAt >= this._decayMs) {
      this._devices.delete(k)
      return 0
    }
    return entry.strikes
  }
}
