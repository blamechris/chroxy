import { join } from 'path'
import { existsSync, readFileSync, unlinkSync, mkdirSync, lstatSync } from 'fs'
import { writeFileRestricted } from './platform.js'
import { configDir, configPath } from './config-dir.js'
import { readBoundedJson } from './utils/small-file.js'
import { probePidLiveness, PID_ALIVE, PID_DEAD } from './utils/pid-liveness.js'

export function getConnectionInfoPath() {
  return configPath('connection.json')
}

const publications = new Map()

export function writeConnectionInfo(info) {
  const dir = configDir()
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'connection.json')
  writeFileRestricted(path, JSON.stringify(info, null, 2))
  publications.set(path, lstatSync(path, { bigint: true }))
}

/**
 * The daemon's discovery record, returned ONLY when its recorded PID is verified
 * alive (#9074). Every other outcome returns null:
 * - no file, or an unreadable file;
 * - a record with a missing or malformed pid;
 * - a dead pid (ESRCH);
 * - an unverified pid (EPERM under a sandbox, or any other probe error; see
 *   utils/pid-liveness.js).
 *
 * Callers use the record to send the daemon's primary bearer to a loopback port, so
 * "could not verify" fails closed exactly like "not running". "Alive" is the probe's
 * claim only: some process with that PID exists. It is not proof that the process
 * is the daemon, or that the daemon listens on the recorded port.
 *
 * Deletion: before #9074 this read deleted the record on ANY probe error. The existing
 * cleanup for a pid proven dead (ESRCH) is retained. Every other failure (EPERM, any
 * other probe error, a missing or malformed pid) now preserves the record: "could not
 * verify" is not "dead".
 *
 * Cleanup rereads the PID and checks the file identity captured before probing.
 * A replaced or modified record is preserved, including a reused PID. The
 * final identity check and unlink are not a cross-process lock.
 *
 * This reader still collapses "unverified" and "not running" into null. A caller that
 * must word them differently uses `readConnectionState()` below (#9229).
 *
 * @param {{ probePidLiveness?: (pid: unknown) => 'alive' | 'dead' | 'unverified' }} [deps]
 * @returns {object|null}
 */
export function readConnectionInfo(deps = {}) {
  return readConnectionState(deps).info
}

/**
 * Why `readConnectionState()` returned no record (#9229). `info` is non-null only
 * for `CONNECTION_ALIVE`.
 */
export const CONNECTION_ALIVE = 'alive'
/** No file, an unreadable or unparseable file, or a non-object record. */
export const CONNECTION_NO_RECORD = 'no_record'
/** The recorded pid is proven gone (ESRCH); the stale record was removed. */
export const CONNECTION_DEAD = 'dead'
/** Liveness could not be established (EPERM, other probe error, missing/malformed pid). The record is kept. */
export const CONNECTION_LIVENESS_UNVERIFIED = 'liveness_unverified'

/**
 * `readConnectionInfo()` plus the reason, so a CLI can word "no daemon" and "could not
 * verify the daemon is running" differently. This is the ONE implementation:
 * `readConnectionInfo()` returns `.info` of this, so the two cannot disagree about
 * when a record (and with it the bearer token) is handed out. `info` is non-null ONLY
 * when the probe says `alive`; `dead` and `unverified` both carry `info: null`.
 * Deletion is unchanged: only `dead` unlinks.
 *
 * @param {{ probePidLiveness?: (pid: unknown) => 'alive' | 'dead' | 'unverified' }} [deps]
 * @returns {{ info: object, reason: 'alive' } | { info: null, reason: 'no_record'|'dead'|'liveness_unverified' }}
 */
export function readConnectionState(deps = {}) {
  const probe = typeof deps.probePidLiveness === 'function' ? deps.probePidLiveness : probePidLiveness
  const connFile = getConnectionInfoPath()
  if (!existsSync(connFile)) return { info: null, reason: CONNECTION_NO_RECORD }
  let info, publication
  try {
    publication = lstatSync(connFile, { bigint: true })
    info = JSON.parse(readFileSync(connFile, 'utf-8'))
  } catch {
    return { info: null, reason: CONNECTION_NO_RECORD }
  }
  if (!info || typeof info !== 'object') return { info: null, reason: CONNECTION_NO_RECORD }
  const liveness = probe(info.pid)
  if (liveness === PID_DEAD) {
    removeRecordedConnectionInfo(info.pid, publication)
    return { info: null, reason: CONNECTION_DEAD }
  }
  if (liveness === PID_ALIVE) return { info, reason: CONNECTION_ALIVE }
  return { info: null, reason: CONNECTION_LIVENESS_UNVERIFIED }
}

function removeRecordedConnectionInfo(pid, publication) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  const path = getConnectionInfoPath()
  try {
    const record = readBoundedJson(path)
    if (record.state !== 'ok' || record.value.pid !== pid) return
    const stat = lstatSync(path, { bigint: true })
    if (publication && (stat.dev !== publication.dev || stat.ino !== publication.ino || stat.mtimeNs !== publication.mtimeNs)) return
    unlinkSync(path)
  } catch (err) {
    if (err?.code !== 'ENOENT') return err
  }
}

// A matching PID alone could be a previous process with a reused PID.
// Returns the error when this process's own record could not be removed.
export function removeConnectionInfo(pid) {
  const publication = publications.get(getConnectionInfoPath())
  return publication ? removeRecordedConnectionInfo(pid, publication) : undefined
}
