/**
 * #9924 — remember which devices were recently evicted for backpressure, so the
 * next connect from one of them gets a reduced bootstrap instead of the same
 * burst that evicted it (a phone on a slow tunnel was closed with code 4008
 * about a second after every reconnect, in a loop).
 *
 * In memory only, keyed by the device id a client reports at auth: no new
 * persistent state, and nothing here can make a connection fail. A strike
 * expires `decayMs` after the device's latest eviction, so a device that stays
 * connected (or stays away) returns to the full bootstrap on its own. The map is
 * capped; the least recently evicted device is forgotten first.
 */

const DEFAULT_DECAY_MS = 10 * 60 * 1000
const DEFAULT_MAX_DEVICES = 256
const MAX_DEVICE_ID_LENGTH = 256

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

  _key(deviceId) {
    return typeof deviceId === 'string' && deviceId.length > 0 && deviceId.length <= MAX_DEVICE_ID_LENGTH
      ? deviceId
      : null
  }

  /**
   * Record one backpressure eviction of `deviceId`. Returns the device's strike
   * count after it, or 0 when there is no usable id (nothing is recorded).
   */
  recordEviction(deviceId) {
    const key = this._key(deviceId)
    if (key === null) return 0
    const now = this._now()
    const prior = this.strikes(key)
    this._devices.delete(key)
    this._devices.set(key, { strikes: prior + 1, lastAt: now })
    while (this._devices.size > this._maxDevices) {
      const oldest = this._devices.keys().next().value
      if (oldest === undefined) break
      this._devices.delete(oldest)
    }
    return prior + 1
  }

  /** Current (undecayed) strike count for `deviceId`; 0 for none or expired. */
  strikes(deviceId) {
    const key = this._key(deviceId)
    if (key === null) return 0
    const entry = this._devices.get(key)
    if (!entry) return 0
    if (this._now() - entry.lastAt >= this._decayMs) {
      this._devices.delete(key)
      return 0
    }
    return entry.strikes
  }
}
