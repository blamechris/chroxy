import { getConnectionInfoPath, writeConnectionInfo } from './connection-info.js'
import { createLogger } from './logger.js'
import { readBoundedJson } from './utils/small-file.js'

export const DISCOVERY_PROTOCOL = 'supervisor-v1'
export const WRITE_RETRY_MS = 1000

// Keep the child's pairing query, but use the supervisor's routable endpoint.
export function connectionForEndpoint(info, endpoint) {
  const query = info.connectionUrl?.split('?')[1] || (info.apiToken ? `token=${info.apiToken}` : '')
  return {
    ...info,
    ...endpoint,
    apiToken: info.apiToken,
    connectionUrl: endpoint.wsUrl
      ? `chroxy://${endpoint.wsUrl.replace(/^wss?:\/\//, '')}${query ? `?${query}` : ''}`
      : null,
  }
}

export function watchDiscovery(onChange) {
  const path = getConnectionInfoPath()
  // Poll only for mixed versions; watchFile can miss a write during registration.
  const timer = setInterval(() => onChange(readBoundedJson(path)), 100)
  timer.unref()
  return () => clearInterval(timer)
}

/** New parents advertise ownership explicitly; old parents need a file bridge. */
export function createChildDiscovery({ env = process.env, send = process.send?.bind(process), parentPid = process.ppid, log = createLogger('discovery'), writeRetryMs = WRITE_RETRY_MS } = {}) {
  const parentPublishes = env.CHROXY_DISCOVERY_PROTOCOL === DISCOVERY_PROTOCOL && typeof send === 'function'
  let current = null
  let ready = false
  let stopWatching = null
  let legacyWarningShown = false
  let writeFailed = false
  let retryAt = 0

  function updateLegacy(record = readBoundedJson(getConnectionInfoPath())) {
    if (!ready || !current) return
    if (record.state !== 'ok' || record.value.pid !== parentPid) {
      if (!legacyWarningShown) log.warn('Legacy supervisor discovery is unavailable. Restart the supervisor to publish current remote connection details.')
      legacyWarningShown = true
      return
    }
    legacyWarningShown = false
    const info = connectionForEndpoint(current, {
      ...record.value,
      port: current.port,
    })
    // Old parents can overwrite a rotated token on tunnel recovery. Repair it.
    if (JSON.stringify(info) === JSON.stringify(record.value)) return
    if (writeFailed && performance.now() < retryAt) return
    // A failed write must not stop the server. A later poll tries again.
    try {
      writeConnectionInfo(info)
      writeFailed = false
    } catch (err) {
      if (!writeFailed) log.warn(`Could not save the connection details; trying again: ${err?.message || err}`)
      writeFailed = true
      retryAt = performance.now() + writeRetryMs
    }
  }

  return {
    publish(info) {
      current = info
      if (!parentPublishes) return updateLegacy()
      // The server keeps serving when the supervisor is gone.
      const failed = (err) => { if (err) log.warn(`Could not send connection details to the supervisor: ${err.message}`) }
      try { send({ type: 'connection_info', info }, failed) } catch (err) { failed(err) }
    },
    // Returns what the child adds to its ready message.
    ready() {
      ready = true
      if (!parentPublishes) {
        updateLegacy()
        stopWatching = watchDiscovery(updateLegacy)
      }
      return { discoveryProtocol: parentPublishes ? DISCOVERY_PROTOCOL : undefined, connectionInfo: current }
    },
    close() { stopWatching?.() },
  }
}
