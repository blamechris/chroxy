/**
 * Build identity of THIS agent-control adapter, and the staleness verdict
 * against the daemon it connected to.
 *
 * An adapter can be a frozen bundle (see scripts/build-agent-control-bundle.mjs)
 * that keeps running long after the daemon moved on. Nothing here refuses to
 * run or changes any gate: it only reports, so a stale adapter cannot go
 * unnoticed. No path, URL, host or token is ever part of the output.
 */
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Replaced by esbuild `define` in a pinned bundle. Guarded by `typeof`, so it
// is simply absent (not a ReferenceError) when running from a checkout.
/* global __CHROXY_AGENT_CONTROL_BUILD__ */

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const REAL_SHA = /^[0-9a-f]{7,40}$/i

function cleanString(value, max = 64) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null
}

/**
 * @returns {{ commit: string|null, serverVersion: string|null, source: 'bundle'|'checkout'|'unknown' }}
 */
export function getAdapterBuildInfo() {
  if (typeof __CHROXY_AGENT_CONTROL_BUILD__ !== 'undefined' && __CHROXY_AGENT_CONTROL_BUILD__ && typeof __CHROXY_AGENT_CONTROL_BUILD__ === 'object') {
    const stamped = __CHROXY_AGENT_CONTROL_BUILD__
    return {
      commit: cleanString(stamped.commit),
      serverVersion: cleanString(stamped.serverVersion),
      source: 'bundle',
    }
  }
  // Source checkout: only when this very file sits at src/agent-control/build-info.js
  // (an unstamped bundle does not, so it falls through to 'unknown').
  try {
    const here = fileURLToPath(import.meta.url)
    const dir = dirname(here)
    if (basename(here) === 'build-info.js' && basename(dir) === 'agent-control' && basename(dirname(dir)) === 'src') {
      const pkg = JSON.parse(readFileSync(join(dir, '..', '..', 'package.json'), 'utf8'))
      const serverVersion = cleanString(pkg?.version)
      if (serverVersion) return { commit: null, serverVersion, source: 'checkout' }
    }
  } catch { /* fall through to unknown */ }
  return { commit: null, serverVersion: null, source: 'unknown' }
}

function parseSemver(value) {
  const m = typeof value === 'string' ? SEMVER.exec(value.trim()) : null
  if (!m) return null
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null }
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] < b.nums[i] ? -1 : 1
  }
  if (a.pre === b.pre) return 0
  if (a.pre === null) return 1 // a release is newer than its prerelease
  if (b.pre === null) return -1
  return a.pre < b.pre ? -1 : 1
}

function realSha(value) {
  return typeof value === 'string' && REAL_SHA.test(value) ? value.toLowerCase() : null
}

/**
 * @param {{ commit?: string|null, serverVersion?: string|null }|null} adapter
 * @param {{ serverVersion?: string|null, serverCommit?: string|null }|null} daemon
 * @returns {'current'|'behind'|'ahead'|'differs'|'unknown'}
 */
export function computeStaleness(adapter, daemon) {
  const mine = parseSemver(adapter?.serverVersion)
  if (!mine) return 'unknown' // no (or malformed) build identity
  const theirs = parseSemver(daemon?.serverVersion)
  if (!theirs) return 'unknown' // daemon did not report a comparable version
  const order = compareSemver(mine, theirs)
  if (order < 0) return 'behind'
  if (order > 0) return 'ahead'
  const a = realSha(adapter?.commit)
  const d = realSha(daemon?.serverCommit)
  if (a && d && !(a.startsWith(d) || d.startsWith(a))) return 'differs'
  return 'current'
}

/** `adapter` block for chroxy_daemon_info: bounded, secret-free. */
export function describeAdapter(buildInfo, daemon) {
  const info = buildInfo || { commit: null, serverVersion: null, source: 'unknown' }
  return {
    serverVersion: info.serverVersion ?? null,
    commit: info.commit ?? null,
    source: info.source ?? 'unknown',
    staleness: computeStaleness(info, daemon),
  }
}

/**
 * Why a verdict is 'unknown': 'adapter' (no or malformed build identity here)
 * or 'daemon' (it reported no comparable version). Null for any other case.
 * Total: never throws.
 */
export function unknownReason(adapter, daemon) {
  try {
    if (!parseSemver(adapter?.serverVersion)) return 'adapter'
    if (!parseSemver(daemon?.serverVersion)) return 'daemon'
  } catch { /* fall through */ }
  return null
}

/** One stderr line for a verdict that deserves a warning, else null. */
export function stalenessWarning(adapter, daemon) {
  const { staleness } = adapter
  if (staleness !== 'behind' && staleness !== 'differs' && staleness !== 'unknown') return null
  const short = (c) => (c ? String(c).slice(0, 12) : null)
  const me = adapter.serverVersion
    ? `${adapter.serverVersion}${adapter.commit ? `, ${short(adapter.commit)}` : ''}`
    : 'unstamped'
  const rebuild = 'Rebuild with scripts/build-agent-control-bundle.mjs.'
  if (staleness === 'behind') {
    return `WARNING: this agent-control build (${me}) is behind the daemon it connected to (${daemon?.serverVersion}). Permission gates and tools may be missing. ${rebuild}`
  }
  if (staleness === 'differs') {
    return `WARNING: this agent-control build (${me}) is a different commit than the daemon it connected to (${daemon?.serverVersion}, ${short(daemon?.serverCommit)}) at the same version. Permission gates and tools may differ. ${rebuild}`
  }
  if (unknownReason(adapter, daemon) === 'daemon') {
    return `WARNING: the daemon this agent-control build (${me}) connected to did not report a comparable version, so this build cannot be compared with it. ${rebuild}`
  }
  return `WARNING: this agent-control build has no recorded build identity (${me}), so it cannot be compared with the daemon it connected to. It may be an old bundle with missing permission gates or tools. ${rebuild}`
}
