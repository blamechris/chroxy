/** Path-only, daemon-lifetime opportunities. Filesystem probes run in a child. */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const CONTINUATION_TTL_MS = 30 * 60_000
const MAX_CONTINUATIONS = 50

/** Longest from an announcement to its baseline probe FINISHING. A queued entry
 * whose remaining budget cannot fit the baseline deadline fails closed without a
 * probe, so the window in which an unannounced replacement could be adopted is at
 * most this. */
export const BASELINE_MAX_WAIT_MS = 10_000
const DEFAULT_BASELINE_DEADLINE_MS = 5000
/** Slack past a batch's budget before the loop stops waiting on a probe that
 * never answers (for example a child stuck in an uninterruptible stat). */
const BATCH_CAP_GRACE_MS = 250
/** How long a list request waits for baseline work already in flight. */
export const LIST_BASELINE_WAIT_MS = 1000

/** One killable worker globally; a stuck syscall cannot fill libuv's pool or
 * create an unbounded process queue. Keep the slot until child close. Refresh
 * calls get `timeoutMs` and return null at once while the slot is held. Baseline
 * calls (`{ baseline: true, waitMs }`) get the longer `baselineTimeoutMs` and wait
 * at most `waitMs` for the slot (a killed child frees it on close); a slot that
 * is not free in time yields null, so a child that cannot be killed cannot park
 * the caller. The worker path seam
 * is direct-test-only, never populated from HTTP input. */
export function createContinuationProbe({
  workerPath = fileURLToPath(new URL('./continuation-metadata-worker.js', import.meta.url)),
  timeoutMs = 1000,
  baselineTimeoutMs = Math.max(timeoutMs, 5000),
} = {}) {
  let active = false
  let waiters = []
  const release = () => {
    active = false
    const queued = waiters
    waiters = []
    for (const wake of queued) wake()
  }
  const waitForSlot = (ms) => new Promise((resolve) => {
    const wake = () => { clearTimeout(timer); resolve(true) }
    const timer = setTimeout(() => { waiters = waiters.filter((w) => w !== wake); resolve(false) }, ms)
    waiters.push(wake)
  })
  const probe = async (entries, { baseline = false, waitMs = baselineTimeoutMs } = {}) => {
    if (entries.length === 0) return null
    const until = Date.now() + waitMs
    while (active) {
      if (!baseline) return null
      const left = until - Date.now()
      if (left <= 0 || !(await waitForSlot(left))) return null
    }
    active = true
    // A slot is released at most once per spawn: a late 'close' after 'error'
    // (or the reverse) must never free a slot a newer probe now holds.
    let released = false
    const releaseOnce = () => { if (released) return; released = true; release() }
    const deadline = baseline ? baselineTimeoutMs : timeoutMs
    return new Promise((resolve) => {
      let child, timer, settled = false, output = ''
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      try {
        child = spawn(process.execPath, ['--', workerPath], { stdio: ['pipe', 'pipe', 'ignore'] })
        timer = setTimeout(() => { finish(null); child.kill('SIGKILL') }, deadline)
        child.on('error', () => { releaseOnce(); finish(null) })
        child.on('close', (code) => {
          releaseOnce()
          let result = null
          if (code === 0) {
            try { result = JSON.parse(output) } catch { /* unavailable */ }
          }
          finish(result)
        })
        child.stdout.on('data', (chunk) => {
          output += chunk
          if (output.length > 65_536) { finish(null); child.kill('SIGKILL') }
        })
        child.stdin.on('error', () => { finish(null); child.kill('SIGKILL') })
        child.stdin.end(JSON.stringify(entries.map(({ id, seedPath, cwd }) => ({ id, seedPath, cwd }))))
      } catch {
        if (child) child.kill('SIGKILL')
        else releaseOnce()
        finish(null)
      }
    })
  }
  probe.baselineTimeoutMs = baselineTimeoutMs
  return probe
}

const probeMetadata = createContinuationProbe()
function expired(entry, now) {
  return now - entry.ts > CONTINUATION_TTL_MS || entry.ts > now + 60_000
}

function failBaseline(entry) {
  entry.fingerprint = null
  entry.baselineFailed = true
  entry.unavailable = 'metadata timeout'
}

const pendingBaseline = (entry, now) => entry.fingerprint === undefined && !entry.baselineFailed && !expired(entry, now)

/** Baseline queue. A baseline is adopted ONLY from a probe batch started for the
 * announcement itself, never from a list/poll refresh and never from a batch the
 * announcement was not part of. One loop runs at a time; an announcement that
 * arrives mid-batch is picked up by the next iteration with its own probe. */
function startBaselines(server) {
  if (server._continuationRefresh) return server._continuationRefresh
  const holder = {}
  holder.promise = (async () => {
    try {
      for (;;) {
        const probe = server._continuationBaselineProbe
        const now = Date.now()
        const batch = [...(server._continuations?.values() || [])].filter((entry) => pendingBaseline(entry, now))
        if (batch.length === 0) return
        const deadline = probe.baselineTimeoutMs ?? DEFAULT_BASELINE_DEADLINE_MS
        // A probe that starts must also finish inside the bound.
        // `_continuationBaselineMaxWaitMs` is a test injection point only (like
        // `_continuationProbe`): nothing in src sets it, so production always uses
        // BASELINE_MAX_WAIT_MS.
        const maxWait = server._continuationBaselineMaxWaitMs ?? BASELINE_MAX_WAIT_MS
        const waiting = batch.filter((entry) => now - entry.receivedAt + deadline > maxWait)
        for (const entry of waiting) failBaseline(entry)
        const live = batch.filter((entry) => !waiting.includes(entry))
        if (live.length === 0) continue
        const waitMs = Math.min(...live.map((entry) => maxWait - deadline - (now - entry.receivedAt)))
        // The probe is raced against the batch budget: a child that never closes
        // cannot park the loop, and a late answer is never read.
        let results = null, cap
        try {
          results = await Promise.race([
            probe(live, { baseline: true, waitMs }),
            new Promise((resolve) => { cap = setTimeout(() => resolve(null), waitMs + deadline + BATCH_CAP_GRACE_MS) }),
          ])
        } catch { /* unavailable */ } finally { clearTimeout(cap) }
        for (const entry of live) {
          if (server._continuations?.get(entry.id) !== entry) continue
          if (!results || !Object.hasOwn(results, entry.id)) {
            // Without the announcement's own initial snapshot we cannot tell
            // whether a later check sees the original file or a replacement.
            failBaseline(entry)
            continue
          }
          entry.fingerprint = results[entry.id]
          entry.unavailable = entry.fingerprint ? null : 'missing'
        }
      }
    } finally {
      holder.done = true
      if (server._continuationRefresh === holder.promise) server._continuationRefresh = null
    }
  })()
  if (!holder.done) server._continuationRefresh = holder.promise
  return holder.promise
}

/** Re-checks entries that already have a baseline. Never adopts one. */
async function refreshEstablished(server, now, probe) {
  if (server._continuationListRefresh) return server._continuationListRefresh
  const entries = [...(server._continuations?.values() || [])]
    .filter((entry) => entry.fingerprint !== undefined && !entry.baselineFailed && !expired(entry, now))
  if (entries.length === 0) return
  const refresh = (async () => {
    const results = await probe(entries)
    for (const entry of entries) {
      if (server._continuations?.get(entry.id) !== entry) continue
      if (!results || !Object.hasOwn(results, entry.id)) { entry.unavailable = 'metadata timeout'; continue }
      const current = results[entry.id]
      entry.unavailable = !current || !entry.fingerprint ? 'missing' : current !== entry.fingerprint ? 'changed' : null
    }
  })()
  server._continuationListRefresh = refresh
  try { await refresh } finally { if (server._continuationListRefresh === refresh) server._continuationListRefresh = null }
}

async function waitBounded(promise, ms) {
  let timer
  try {
    await Promise.race([promise.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, ms) })])
  } finally { clearTimeout(timer) }
}

// `server._continuationProbe` is a test injection point only: nothing on the
// HTTP path ever sets it, so production always uses the isolated child probe.
// It serves tests/continuations.test.js, which pins both defaults below.
export function recordContinuation(server, event, now = Date.now(), probe = server._continuationProbe ?? probeMetadata) {
  const { seedPath, cwd } = event.data
  const id = createHash('sha256').update(JSON.stringify([cwd, seedPath])).digest('hex')
  if (!server._continuations) server._continuations = new Map()
  const previous = server._continuations.get(id)
  if (previous && event.ts <= previous.ts) return { opportunity: previous, duplicate: true }
  const opportunity = { id, seedPath, cwd, ts: event.ts, receivedAt: now, fingerprint: undefined, unavailable: 'checking metadata' }
  server._continuations.delete(id)
  server._continuations.set(id, opportunity)
  while (server._continuations.size > MAX_CONTINUATIONS) server._continuations.delete(server._continuations.keys().next().value)
  // The isolated probe never delays the ingest acknowledgement. An announcement
  // that lands while a batch is running is queued behind it and gets its own.
  server._continuationBaselineProbe = probe
  void startBaselines(server).catch(() => {})
  return { opportunity, duplicate: false }
}

export async function listContinuations(server, now = Date.now(), probe = server._continuationProbe ?? probeMetadata) {
  // Bounded wait for baseline work; a still-pending entry reads 'checking metadata'.
  if (server._continuationRefresh) await waitBounded(server._continuationRefresh, server._continuationListWaitMs ?? LIST_BASELINE_WAIT_MS)
  // The one probe worker may still be busy with a baseline: do not probe, and do
  // not turn that busy answer into a spurious 'metadata timeout'.
  const busy = Boolean(server._continuationRefresh)
  if (!busy) await refreshEstablished(server, now, probe)
  return [...(server._continuations?.values() || [])].reverse().map((entry) => {
    // An established entry that could not be re-verified (baseline work holds
    // the worker) must not keep reading 'available'. Response only: state is
    // untouched, so it re-verifies normally once the worker is free.
    const stale = busy && entry.unavailable === null && entry.fingerprint !== undefined && !entry.baselineFailed
    const unavailable = expired(entry, now) ? 'expired' : stale ? 'checking metadata' : entry.unavailable
    return { id: entry.id, seedPath: entry.seedPath, cwd: entry.cwd, ts: entry.ts, available: unavailable === null, unavailable }
  })
}
