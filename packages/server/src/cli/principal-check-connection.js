/** Read address metadata only. This resolver never selects a host credential. */
import { readFileSync, statSync } from 'node:fs'
import { getConnectionInfoPath } from '../connection-info.js'
import { probePidLiveness, PID_ALIVE, PID_DEAD } from '../utils/pid-liveness.js'

const validPort = value => Number.isInteger(value) && value > 0 && value <= 65535

function localUrlPort(value) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) return null
    const port = Number(url.port)
    return validPort(port) ? port : null
  } catch { return null }
}

export function resolvePrincipalCheckConnection(options = {}, deps = {}) {
  if (options.port !== undefined) {
    const port = /^\d+$/.test(String(options.port)) ? Number(options.port) : NaN
    return validPort(port) ? { ok: true, url: `ws://127.0.0.1:${port}` } : { ok: false, reason: 'bad_port' }
  }
  // connection.json also contains the owner's token. Only these metadata fields
  // are selected; no credential resolver, environment token or keychain is used.
  let port, pid
  try {
    const path = deps.connectionInfoPath || getConnectionInfoPath()
    if (statSync(path).size > 65536) return { ok: false, reason: 'not_running' }
    const info = JSON.parse(readFileSync(path, 'utf8'))
    if (!info || typeof info !== 'object' || Array.isArray(info)) return { ok: false, reason: 'not_running' }
    pid = info.pid
    port = validPort(info.port) ? info.port : localUrlPort(info.httpUrl) || localUrlPort(info.wsUrl)
  } catch { return { ok: false, reason: 'not_running' } }
  const liveness = (deps.probePidLiveness || probePidLiveness)(pid)
  if (liveness === PID_DEAD) return { ok: false, reason: 'not_running' }
  if (liveness !== PID_ALIVE) return { ok: false, reason: 'liveness_unverified' }
  // A missing port is not evidence of the default listener. Ask for --port.
  if (!port) return { ok: false, reason: 'missing_port' }
  return { ok: true, url: `ws://127.0.0.1:${port}` }
}
