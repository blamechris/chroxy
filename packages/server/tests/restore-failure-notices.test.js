import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { ServerSessionRestoreFailedSchema, ServerFailedRestoresListSchema, ServerFailedRestoreActionResultSchema, CLIENT_CAPABILITIES } from '@chroxy/protocol'
import { SessionManager as RealSessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { sendPostAuthInfo } from '../src/ws-history.js'
import {
  restoreFailureNoticeFrames,
  restoreFailureSummaryFrame,
  RESTORE_SUMMARY_ERROR_CODE,
  RESTORE_SUMMARY_ID_PREFIX,
} from '../src/restore-failure-notices.js'
import { createSpy } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

/**
 * #9927 — every connect re-sent one `session_restore_failed` per parked failed
 * restore (27 on one daemon), and nothing could make them stop. A connecting
 * client now gets at most one restore frame, acknowledged failures are not
 * announced (and the acknowledgement survives a restart, per failure), and a
 * failure that can never succeed can be discarded with its history archived.
 *
 * The daemon here is a REAL SessionManager booted from a synthetic state file
 * (temp `stateFilePath`, so the archive is a temp directory too). The parked
 * entries are 25h stale and carry the #8858 marker, so the boot re-parks them
 * from the marker without constructing any provider.
 */

const HOUR = 60 * 60 * 1000
const LOCATOR_MESSAGE = 'Codex native restore: this saved session has no native locator; create a new session explicitly'
const hex = (n, width = 32) => n.toString(16).padStart(width, '0')

/** start() rejects only when the test says so. */
class DeadStart9927 extends EventEmitter {
  constructor(opts) { super(); this.cwd = opts.cwd; this.isRunning = false; this.resumeSessionId = null; this.permissionMode = 'approve' }
  static get capabilities() { return {} }
  start() { return new Promise((_resolve, reject) => { this._reject = reject }) }
  _failStart(err) { this._reject(err) }
  destroy() {} interrupt() {} sendMessage() {} setModel() {} setPermissionMode() {}
}
declareUnknownCustomization(DeadStart9927)
registerProvider('test-dead-start-9927', DeadStart9927)

const instances = []
class SessionManager extends RealSessionManager {
  constructor(opts) {
    super(opts)
    instances.push(this)
  }
}

let dir = null
afterEach(() => {
  for (const instance of instances.splice(0)) {
    try { instance.destroyAll() } catch { /* ignore */ }
  }
  if (dir) { rmSync(dir, { recursive: true, force: true }); dir = null }
})

function parkedEntry(i, { code = 'CODEX_NATIVE_LOCATOR_MISSING', message = LOCATOR_MESSAGE, ageMs = 25 * HOUR, extra = {}, marker = {} } = {}) {
  return {
    id: hex(i + 1),
    name: `Codex ${i % 6}`,
    provider: 'codex',
    cwd: `/tmp/fixture-9927/project-${i}`,
    lastActivityAt: Date.now() - ageMs,
    history: [{ type: 'message', messageType: 'user_input', content: `fixture ${i}` }],
    failedRestore: { code, message, failureId: hex(1000 + i), ...marker },
    ...extra,
  }
}

function writeState(statePath, sessions) {
  writeFileSync(statePath, JSON.stringify({ version: 1, timestamp: Date.now(), sessions }))
}

function bootDaemon(sessions, opts = {}) {
  if (!dir) dir = mkdtempSync(join(tmpdir(), 'chroxy-9927-'))
  const statePath = join(dir, 'state.json')
  if (sessions) writeState(statePath, sessions)
  return reboot(statePath, opts)
}

function reboot(statePath, opts = {}) {
  const sm = new SessionManager({ stateFilePath: statePath, skipPreflight: true, ...opts })
  sm.restoreState()
  return { sm, statePath }
}

const readDisk = (statePath) => JSON.parse(readFileSync(statePath, 'utf8'))

// -- the post-auth path, as ws-history.test.js drives it --

function connect(sessionManager, client) {
  const sends = []
  const ws = { readyState: 1, send() {}, close: createSpy() }
  const ctx = {
    clients: new Map([[ws, {
      id: 'client-9927', socketIp: '10.0.0.1', activeSessionId: null, encryptionPending: false,
      postAuthQueue: null, _flushing: false, _flushOverflow: null, ...client,
    }]]),
    sessionManager,
    cliSession: null,
    defaultSessionId: null,
    serverMode: 'multi',
    serverVersion: '0.2.0',
    latestVersion: '0.2.0',
    gitInfo: { commit: 'abc1234' },
    encryptionEnabled: false,
    localhostBypass: false,
    keyExchangeTimeoutMs: 5000,
    protocolVersion: 3,
    minProtocolVersion: 1,
    webTaskManager: { getFeatureStatus: () => ({ available: false, remote: false, teleport: false }) },
    send: (_ws, msg) => sends.push(msg),
    broadcast: createSpy(),
    getConnectedClientList: () => [],
    permissions: { resendPendingPermissions: createSpy() },
  }
  sendPostAuthInfo(ctx, ws)
  return {
    sends,
    restoreFrames: sends.filter((m) => m.type === 'session_restore_failed'),
    roster: sends.find((m) => m.type === 'session_list'),
  }
}

// The client classes of docs/security/bearer-token-authority.md §2. The phone app
// installed today advertises CLIENT_CAPABILITIES.mobile, which has no report capability.
const PHONE = { isPrimaryToken: false, boundSessionId: null, clientCapabilities: new Set(CLIENT_CAPABILITIES.mobile) }
const DASHBOARD = { isPrimaryToken: true, boundSessionId: null, clientCapabilities: new Set(CLIENT_CAPABILITIES.desktop) }
const OLD_PRIMARY = { isPrimaryToken: true, boundSessionId: null, clientCapabilities: new Set() }
const NO_CAPABILITIES = { isPrimaryToken: false, boundSessionId: null }
const FUTURE_PHONE = { ...PHONE, clientCapabilities: new Set([...CLIENT_CAPABILITIES.mobile, 'startup_restore_report_v1']) }
const bound = (sessionId) => ({ isPrimaryToken: false, boundSessionId: sessionId, clientCapabilities: new Set(CLIENT_CAPABILITIES.mobile) })
const PRINCIPAL = { isPrimaryToken: false, boundSessionId: 'principal-sentinel-9927', principal: { principalId: 'pr-1', tier: 'observe' }, clientCapabilities: new Set() }

const twentySeven = () => Array.from({ length: 27 }, (_, i) => parkedEntry(i))

describe('#9927 connect-time restore notices', () => {
  it('a non-primary client connecting with 27 parked failures receives at most one restore-summary frame', () => {
    const { sm } = bootDaemon(twentySeven())
    assert.equal(sm.getFailedRestores().length, 27, 'control: 27 failures are parked')
    const { restoreFrames } = connect(sm, PHONE)
    assert.equal(restoreFrames.length, 1)
    const [summary] = restoreFrames
    assert.equal(summary.name, '27 sessions')
    assert.equal(summary.errorCode, RESTORE_SUMMARY_ERROR_CODE)
    assert.ok(summary.sessionId.startsWith(RESTORE_SUMMARY_ID_PREFIX), summary.sessionId)
    assert.equal('cwd' in summary, false, 'no host path in the summary')
    assert.ok(summary.errorMessage.startsWith(LOCATOR_MESSAGE), 'the shared reason is kept')
    assert.doesNotThrow(() => ServerSessionRestoreFailedSchema.parse(summary))
  })

  it('the summary is the same frame on every connect, so a dismissal on the phone holds', () => {
    const { sm } = bootDaemon(twentySeven())
    const first = connect(sm, PHONE).restoreFrames
    const second = connect(sm, PHONE).restoreFrames
    assert.deepEqual(second, first)
  })

  it('a client advertising no capabilities (an older build) gets one schema-valid frame it already understands', () => {
    const { sm } = bootDaemon(twentySeven())
    for (const client of [NO_CAPABILITIES, OLD_PRIMARY]) {
      const { restoreFrames, roster } = connect(sm, client)
      assert.equal(restoreFrames.length, 1)
      assert.equal(roster.startupRestoreReport, undefined)
      const frame = ServerSessionRestoreFailedSchema.parse(restoreFrames[0])
      // store-core renders "Failed to restore <name>: <errorMessage>".
      assert.equal(`Failed to restore ${frame.name}: ${frame.errorMessage}`.startsWith('Failed to restore 27 sessions: Codex native restore'), true)
    }
  })

  it('one parked failure is sent as itself, not as a summary', () => {
    const { sm } = bootDaemon([parkedEntry(0)])
    const { restoreFrames } = connect(sm, PHONE)
    assert.equal(restoreFrames.length, 1)
    assert.equal(restoreFrames[0].sessionId, hex(1))
    assert.equal(restoreFrames[0].name, 'Codex 0')
    assert.equal(restoreFrames[0].cwd, '/tmp/fixture-9927/project-0')
  })

  it('a capable unbound client gets the startup report and no restore frame: the dashboard and a future phone', () => {
    const { sm } = bootDaemon(twentySeven())
    for (const client of [DASHBOARD, FUTURE_PHONE]) {
      const { restoreFrames, roster } = connect(sm, client)
      assert.deepEqual(restoreFrames, [])
      assert.equal(roster.startupRestoreReport?.failedRestore, 27)
    }
  })

  it('a client bound to one parked session learns only about that session', () => {
    const { sm } = bootDaemon(twentySeven())
    const { restoreFrames, roster, sends } = connect(sm, bound(hex(5)))
    assert.equal(restoreFrames.length, 1)
    assert.equal(restoreFrames[0].sessionId, hex(5))
    assert.equal(roster.startupRestoreReport, undefined)
    const wire = JSON.stringify(sends)
    for (let i = 0; i < 27; i++) {
      if (i === 4) continue
      assert.equal(wire.includes(`project-${i}"`), false, `nothing about parked session ${i}`)
      assert.equal(wire.includes(hex(i + 1)), false, `no id of parked session ${i}`)
    }
    assert.equal(wire.includes('27 sessions'), false, 'no count of sessions it may not see')
  })

  it('a client bound to a session that is not parked gets no restore frame', () => {
    const { sm } = bootDaemon(twentySeven())
    const { restoreFrames, roster } = connect(sm, bound('f'.repeat(32)))
    assert.deepEqual(restoreFrames, [])
    assert.equal(roster.startupRestoreReport, undefined)
  })

  it('an agent principal gets no roster and no restore frame', () => {
    const { sm } = bootDaemon(twentySeven())
    const { restoreFrames, roster } = connect(sm, PRINCIPAL)
    assert.deepEqual(restoreFrames, [])
    assert.equal(roster, undefined)
  })
})

describe('#9927 restore-failure-notices builders', () => {
  const failure = (i, over = {}) => ({
    sessionId: hex(i), failureId: hex(500 + i), name: `S${i}`, provider: 'codex', cwd: `/p/${i}`,
    errorCode: 'X', errorMessage: 'gone.', historyLength: 2, ...over,
  })

  it('sends nothing, the failure, or one summary', () => {
    assert.deepEqual(restoreFailureNoticeFrames([]), [])
    assert.equal(restoreFailureNoticeFrames([failure(1)])[0].sessionId, hex(1))
    const many = restoreFailureNoticeFrames([failure(1), failure(2), failure(3)])
    assert.equal(many.length, 1)
    assert.equal(many[0].name, '3 sessions')
  })

  it('the summary id does not depend on order but changes when the set of failures changes', () => {
    const a = restoreFailureSummaryFrame([failure(1), failure(2)])
    const b = restoreFailureSummaryFrame([failure(2), failure(1)])
    const c = restoreFailureSummaryFrame([failure(1), failure(3)])
    const d = restoreFailureSummaryFrame([failure(1), failure(2, { failureId: hex(999) })])
    assert.equal(a.sessionId, b.sessionId)
    assert.notEqual(a.sessionId, c.sessionId)
    assert.notEqual(a.sessionId, d.sessionId, 'a new failure of the same session is a new summary')
  })

  it('names a shared reason once, and no reason when they differ', () => {
    assert.ok(restoreFailureSummaryFrame([failure(1), failure(2)]).errorMessage.startsWith('gone. Their history'))
    const mixed = restoreFailureSummaryFrame([failure(1), failure(2, { errorMessage: 'other', provider: 'claude-sdk' })])
    assert.ok(mixed.errorMessage.startsWith('Their history'))
    assert.equal(mixed.provider, 'multiple')
  })
})

describe('#9927 acknowledging parked failures', () => {
  it('an acknowledged failure is not announced on connect nor counted in the startup report', async () => {
    const { sm } = bootDaemon(twentySeven())
    assert.deepEqual((await sm.acknowledgeFailedRestores({ all: true })), { ok: true, count: 27 })
    assert.deepEqual(connect(sm, PHONE).restoreFrames, [])
    assert.equal(connect(sm, DASHBOARD).roster.startupRestoreReport, undefined)
    assert.equal(sm.getFailedRestores().length, 27, 'still parked: listed, retryable, readable')
  })

  it('does not acknowledge the same entry twice while the write is held', { timeout: 5000 }, async () => {
    const { sm } = bootDaemon([parkedEntry(0)])
    const real = sm._persistence._writer
    let acknowledge
    sm._persistence._writer = request => {
      const ack = real(request)
      return new Promise(resolve => { acknowledge = () => resolve(ack) })
    }
    const first = sm.acknowledgeFailedRestores({ sessionId: hex(1) })
    assert.equal(typeof acknowledge, 'function')
    try {
      const second = await sm.acknowledgeFailedRestores({ sessionId: hex(1) })
      assert.equal(second.ok, false)
      assert.equal(second.count, 0)
    } finally {
      acknowledge()
      sm._persistence._writer = real
    }
    assert.deepEqual(await first, { ok: true, count: 1 })
  })

  it('does not discard the same entry twice while the removal write is held', { timeout: 5000 }, async () => {
    const { sm } = bootDaemon([parkedEntry(0)])
    const real = sm._persistence._writer
    let acknowledge
    sm._persistence._writer = request => {
      const ack = real(request)
      return new Promise(resolve => { acknowledge = () => resolve(ack) })
    }
    const first = sm.discardFailedRestores({ sessionId: hex(1) })
    assert.equal(typeof acknowledge, 'function')
    try {
      const second = await sm.discardFailedRestores({ sessionId: hex(1) })
      assert.equal(second.ok, false)
      assert.equal(second.count, 0)
    } finally {
      acknowledge()
      sm._persistence._writer = real
    }
    assert.equal((await first).count, 1)
  })

  it('the acknowledgement survives a daemon restart', async () => {
    const { sm, statePath } = bootDaemon(twentySeven())
    await sm.acknowledgeFailedRestores({ all: true })
    const marker = readDisk(statePath).sessions.find((s) => s.id === hex(1)).failedRestore
    assert.equal(marker.acknowledged, true)
    assert.equal(marker.failureId, hex(1000), 'keyed to the same failure')
    sm.destroyAll()
    const { sm: restarted } = reboot(statePath)
    assert.equal(restarted.getFailedRestores().length, 27)
    assert.deepEqual(connect(restarted, PHONE).restoreFrames, [])
    assert.equal(readDisk(statePath).sessions.find((s) => s.id === hex(1)).failedRestore.acknowledged, true, 'and is written again')
  })

  it('one acknowledged failure leaves the others announced', async () => {
    const { sm } = bootDaemon([parkedEntry(0), parkedEntry(1)])
    assert.deepEqual((await sm.acknowledgeFailedRestores({ sessionId: hex(1) })), { ok: true, count: 1 })
    assert.deepEqual((await sm.acknowledgeFailedRestores({ sessionId: hex(1) })), { ok: true, count: 0 }, 'idempotent')
    assert.deepEqual(connect(sm, PHONE).restoreFrames.map((f) => f.sessionId), [hex(2)])
    assert.equal((await sm.acknowledgeFailedRestores({ sessionId: 'f'.repeat(32) })).code, 'FAILED_RESTORE_NOT_FOUND')
  })

  it('a NEW failure after the acknowledgement is announced: a new parked entry', async () => {
    const { sm, statePath } = bootDaemon(twentySeven())
    await sm.acknowledgeFailedRestores({ all: true })
    sm.destroyAll()
    const disk = readDisk(statePath)
    disk.sessions.push(parkedEntry(40))
    writeState(statePath, disk.sessions)
    const { sm: restarted } = reboot(statePath)
    const { restoreFrames } = connect(restarted, PHONE)
    assert.deepEqual(restoreFrames.map((f) => f.sessionId), [hex(41)])
  })

  it('a NEW failure of an acknowledged session (a Retry that fails again) is announced', async () => {
    const { sm, statePath } = bootDaemon([parkedEntry(0)])
    await sm.acknowledgeFailedRestores({ all: true })
    assert.deepEqual(connect(sm, PHONE).restoreFrames, [])
    sm._attemptRestoreOne = () => { throw Object.assign(new Error('still no locator'), { code: 'CODEX_NATIVE_LOCATOR_MISSING' }) }
    const retry = await sm.retryFailedRestore(hex(1))
    assert.equal(retry.ok, false)
    assert.deepEqual(connect(sm, PHONE).restoreFrames.map((f) => f.sessionId), [hex(1)])
    const marker = readDisk(statePath).sessions[0].failedRestore
    assert.notEqual(marker.failureId, hex(1000))
    assert.equal('acknowledged' in marker, false)
  })

  it('a parked entry retried at boot whose provider start then rejects for the same reason keeps its identity and acknowledgement', async () => {
    // Under 24h stale, so the boot RETRIES it; the start fails asynchronously,
    // as START_FAILED, which is what it was parked with.
    const { sm, statePath } = bootDaemon([parkedEntry(0, {
      code: 'START_FAILED', message: 'start failed',
      ageMs: 1 * HOUR, extra: { provider: 'test-dead-start-9927', cwd: tmpdir() }, marker: { acknowledged: true },
    })])
    const meta = []
    sm.on('session_restore_failed', (_payload, failureId, details) => meta.push({ failureId, acknowledged: details?.acknowledged }))
    assert.equal(sm.getFailedRestores().length, 0, 'control: the boot started it again')
    sm.getSession(hex(1)).session._failStart(new Error('start failed'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(meta, [{ failureId: hex(1000), acknowledged: true }])
    assert.equal(sm.getFailedRestores().length, 1, 'parked again')
    assert.deepEqual(connect(sm, PHONE).restoreFrames, [])
    assert.equal(readDisk(statePath).sessions[0].failedRestore.acknowledged, true)
  })

  it('a parked entry retried at boot whose provider start then rejects for a DIFFERENT reason is announced again', async () => {
    const { sm, statePath } = bootDaemon([parkedEntry(0, {
      ageMs: 1 * HOUR, extra: { provider: 'test-dead-start-9927', cwd: tmpdir() }, marker: { acknowledged: true },
    })])
    const meta = []
    sm.on('session_restore_failed', (_payload, failureId, details) => meta.push({ failureId, acknowledged: details?.acknowledged }))
    sm.getSession(hex(1)).session._failStart(new Error('start failed'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(meta.length, 1)
    assert.notEqual(meta[0].failureId, hex(1000), 'a new failure id')
    assert.equal(meta[0].acknowledged, false)
    assert.deepEqual(connect(sm, PHONE).restoreFrames.map((f) => f.errorCode), ['START_FAILED'])
    const marker = readDisk(statePath).sessions[0].failedRestore
    assert.equal(marker.code, 'START_FAILED')
    assert.equal('acknowledged' in marker, false)
  })

  it('a boot retry that re-parks with a different code (locator missing, then directory gone) is announced again', () => {
    // Under 24h stale, so the boot RETRIES it, and its directory is gone now.
    const missingCwd = join(tmpdir(), 'chroxy-9927-gone', hex(77))
    assert.equal(existsSync(missingCwd), false, 'control: the directory does not exist')
    const { sm, statePath } = bootDaemon([parkedEntry(0, {
      ageMs: 1 * HOUR, extra: { provider: 'test-dead-start-9927', cwd: missingCwd }, marker: { acknowledged: true },
    })])
    const [row] = sm.getFailedRestores()
    assert.equal(row.errorCode, 'INVALID_DIRECTORY', 'control: it failed for the new reason')
    assert.equal(row.acknowledged, false)
    assert.deepEqual(connect(sm, PHONE).restoreFrames.map((f) => f.sessionId), [hex(1)])
    const marker = readDisk(statePath).sessions[0].failedRestore
    assert.notEqual(marker.failureId, hex(1000))
    assert.equal('acknowledged' in marker, false)
  })

  it('failed_restores_list rows say which failures are acknowledged', async () => {
    const { sm } = bootDaemon([parkedEntry(0), parkedEntry(1)])
    assert.deepEqual(sm.getFailedRestores().map((r) => r.acknowledged), [false, false])
    await sm.acknowledgeFailedRestores({ sessionId: hex(2) })
    const wire = ServerFailedRestoresListSchema.parse({ type: 'failed_restores_list', generatedAt: new Date().toISOString(), restores: sm.getFailedRestores() })
    assert.deepEqual(wire.restores.map((r) => [r.sessionId, r.acknowledged]), [[hex(1), false], [hex(2), true]])
  })

  it('a failed state write is reported, acknowledges nothing, and a repeat writes again', async () => {
    const { sm, statePath } = bootDaemon([parkedEntry(0)])
    let writes = 0
    sm._flushPersist = () => { writes++; return false }
    const failed = (await sm.acknowledgeFailedRestores({ sessionId: hex(1) }))
    assert.deepEqual(failed, { ...failed, ok: false, count: 0, code: 'FAILED_RESTORE_PERSIST_FAILED' })
    assert.doesNotThrow(() => ServerFailedRestoreActionResultSchema.parse({ type: 'failed_restore_action_result', ...failed }))
    assert.equal(sm.getFailedRestores()[0].acknowledged, false, 'rolled back in memory')
    assert.equal(connect(sm, PHONE).restoreFrames.length, 1, 'still announced')
    assert.equal((await sm.acknowledgeFailedRestores({ all: true })).code, 'FAILED_RESTORE_PERSIST_FAILED', 'a repeat tries the write again')
    assert.equal(writes, 2)
    delete sm._flushPersist
    assert.deepEqual((await sm.acknowledgeFailedRestores({ sessionId: hex(1) })), { ok: true, count: 1 })
    assert.equal(readDisk(statePath).sessions[0].failedRestore.acknowledged, true)
  })

  it('an acknowledgement is not honoured without a valid failureId it was written for', () => {
    // The marker's acknowledgement is only trusted together with its failureId.
    const { sm } = bootDaemon([parkedEntry(0, { marker: { acknowledged: true, failureId: 'not-a-failure-id' } })])
    assert.equal(connect(sm, PHONE).restoreFrames.length, 1)
  })
})

describe('#9927 discarding parked failures', () => {
  it('discards every failure that can never succeed, keeping its transcript in the archive', async () => {
    const recoverable = parkedEntry(30, { code: 'INVALID_DIRECTORY', message: 'Directory does not exist' })
    const withWorktree = parkedEntry(31, { extra: { worktreePath: '/tmp/fixture-9927/wt', worktreeRepoDir: '/tmp/fixture-9927/repo' } })
    const { sm, statePath } = bootDaemon([...twentySeven(), recoverable, withWorktree])
    sm._discardClock = () => 0 // the count cap is under test, not the time budget
    // 27 is over the 25-entry batch: the first call says how many it left.
    assert.deepEqual((await sm.discardFailedRestores({ all: true })), { ok: true, count: 25, kept: 1, remaining: 2 })
    assert.equal(sm.getFailedRestores().length, 4)
    assert.deepEqual((await sm.discardFailedRestores({ all: true })), { ok: true, count: 2, kept: 1, remaining: 0 })
    assert.deepEqual((await sm.discardFailedRestores({ all: true })), { ok: true, count: 0, kept: 1, remaining: 0 }, 'nothing left to do')
    assert.deepEqual(sm.getFailedRestores().map((f) => f.sessionId).sort(), [hex(31), hex(32)])
    const archived = sm.listArchivedSessions().sessions
    assert.equal(archived.length, 27)
    assert.ok(archived.every((row) => row.reason === 'failed_restore_dismissed'))
    const page = await sm.getArchivedSessionHistory(archived.find((row) => row.sessionId === hex(3)).archiveId)
    assert.equal(page.ok, true)
    assert.equal(page.entries[0].content, 'fixture 2', 'the transcript stays readable')
    assert.equal(readDisk(statePath).sessions.length, 2, 'dropped from the state file')
  })

  it('discards one failure by id, refuses a worktree-backed one and reports a stale id', async () => {
    const withWorktree = parkedEntry(1, { extra: { worktreePath: '/tmp/fixture-9927/wt' } })
    const { sm } = bootDaemon([parkedEntry(0), withWorktree])
    assert.deepEqual((await sm.discardFailedRestores({ sessionId: hex(1) })), { ok: true, count: 1, kept: 0 })
    const refused = (await sm.discardFailedRestores({ sessionId: hex(2) }))
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'FAILED_RESTORE_WORKTREE_KEPT')
    assert.equal(sm.getFailedRestores().length, 1)
    assert.equal((await sm.discardFailedRestores({ sessionId: hex(1) })).code, 'FAILED_RESTORE_NOT_FOUND')
  })

  it('keeps the entry when its history cannot be archived (archiving turned off)', async () => {
    const { sm } = bootDaemon([parkedEntry(0)], { sessionArchive: { enabled: false } })
    const result = (await sm.discardFailedRestores({ sessionId: hex(1) }))
    assert.equal(result.ok, false)
    assert.equal(result.code, 'FAILED_RESTORE_ARCHIVE_SKIPPED')
    assert.equal(result.kept, 1)
    assert.equal(sm.getFailedRestores().length, 1, 'the only copy is not dropped')
  })

  it('keeps the entry when the archive writes nothing because the record is over its size cap', async () => {
    // ~100 bytes: any record of this history is over it, so the archive skips it.
    const { sm, statePath } = bootDaemon([parkedEntry(0), parkedEntry(1)], { sessionArchive: { enabled: true, maxMegabytes: 0.0001 } })
    const one = (await sm.discardFailedRestores({ sessionId: hex(1) }))
    assert.deepEqual(one, { ...one, ok: false, count: 0, kept: 1, code: 'FAILED_RESTORE_ARCHIVE_FULL', reason: 'archive_full' })
    const all = (await sm.discardFailedRestores({ all: true }))
    assert.deepEqual(all, { ...all, ok: false, count: 0, kept: 2, remaining: 0, code: 'FAILED_RESTORE_ARCHIVE_FULL', reason: 'archive_full' })
    assert.doesNotThrow(() => ServerFailedRestoreActionResultSchema.parse({ type: 'failed_restore_action_result', ...all }))
    assert.equal(sm.listArchivedSessions().sessions.length, 0, 'control: nothing was archived')
    assert.equal(sm.getFailedRestores().length, 2, 'both kept')
    assert.equal(sm.getFailedRestoreHistory(hex(1)).entries[0].content, 'fixture 0', 'the transcript is still readable')
    assert.equal(readDisk(statePath).sessions.length, 2, 'and still on disk')
  })

  it('keeps the entry when the archive write fails', async () => {
    const { sm, statePath } = bootDaemon([parkedEntry(0)])
    const archiveDir = join(dir, 'archive')
    rmSync(archiveDir, { recursive: true, force: true })
    writeFileSync(archiveDir, 'a file where the archive directory should be')
    const result = (await sm.discardFailedRestores({ sessionId: hex(1) }))
    assert.deepEqual(result, { ...result, ok: false, count: 0, kept: 1, code: 'FAILED_RESTORE_ARCHIVE_FAILED' })
    assert.equal(sm.getFailedRestores().length, 1)
    assert.equal(readDisk(statePath).sessions.length, 1)
    rmSync(archiveDir, { force: true })
    assert.deepEqual((await sm.discardFailedRestores({ sessionId: hex(1) })), { ok: true, count: 1, kept: 0 }, 'discarded once the archive works')
  })

  it('discards an entry with no history whatever the archive does', async () => {
    const { sm } = bootDaemon([parkedEntry(0, { extra: { history: [] } })], { sessionArchive: { enabled: false } })
    assert.deepEqual((await sm.discardFailedRestores({ sessionId: hex(1) })), { ok: true, count: 1, kept: 0 })
    assert.deepEqual(sm.getFailedRestores(), [])
  })

  it('a failed state write after the archive is reported, not claimed as persisted; discarding again after a restart is safe', async () => {
    const { sm, statePath } = bootDaemon([parkedEntry(0)])
    sm._flushPersist = () => false
    const result = (await sm.discardFailedRestores({ sessionId: hex(1) }))
    assert.deepEqual(result, { ...result, ok: false, count: 1, kept: 0, code: 'FAILED_RESTORE_PERSIST_FAILED' })
    assert.doesNotThrow(() => ServerFailedRestoreActionResultSchema.parse({ type: 'failed_restore_action_result', ...result }))
    assert.equal(sm.listArchivedSessions().sessions.length, 1, 'the history is in the archive')
    assert.deepEqual(readDisk(statePath).sessions.map((s) => s.id), [hex(1)], 'the old state file still lists it')
    // A restart before any later write succeeds parks it again; discarding again
    // writes and verifies its own complete record instead of reusing the first.
    const { sm: restarted } = reboot(statePath)
    assert.equal(restarted.getFailedRestores().length, 1)
    assert.deepEqual((await restarted.discardFailedRestores({ sessionId: hex(1) })), { ok: true, count: 1, kept: 0 })
    const copies = restarted.listArchivedSessions().sessions
    assert.equal(copies.length, 2, 'a restarted parked move writes its own new record')
    assert.equal(new Set(copies.map(row => row.archiveId)).size, 2)
    for (const row of copies) {
      const page = await restarted.getArchivedSessionHistory(row.archiveId)
      assert.equal(page.ok, true)
      assert.equal(page.entries[0].content, 'fixture 0')
    }
    assert.deepEqual(readDisk(statePath).sessions, [])
  })
  for (const action of ['acknowledgeFailedRestores', 'discardFailedRestores']) {
    it(`${action} keeps the original failure in the frozen shutdown write`, async () => {
      const { sm, statePath } = bootDaemon([parkedEntry(0)])
      const real = sm._persistence._writer
      let entered
      const writing = new Promise(resolve => { entered = resolve })
      let acknowledge
      sm._persistence._writer = request => {
        entered()
        return new Promise(resolve => { acknowledge = () => resolve(real(request)) })
      }
      const actionResult = sm[action]({ sessionId: hex(1) })
      await writing
      const final = sm.destroyAll()
      sm._persistence._writer = real
      acknowledge()
      assert.equal((await actionResult).ok, false, 'shutdown cancels the pending action')
      assert.equal((await final).result, 'published')
      const saved = readDisk(statePath).sessions.find(entry => entry.id === hex(1))
      assert.ok(saved, 'the frozen final snapshot keeps the failure')
      assert.equal(!!saved.failedRestore.acknowledged, false)
    })

    it(`${action} corrects a failed acknowledgement even with another snapshot pending`, async () => {
      const { sm, statePath } = bootDaemon([parkedEntry(0)])
      const writer = sm._persistence._writer
      const gate = Promise.withResolvers()
      const entered = Promise.withResolvers()
      let first = true
      sm._persistence._writer = request => {
        if (!first) return writer(request)
        first = false
        entered.resolve()
        return gate.promise
      }
      const actionResult = sm[action]({ sessionId: hex(1) })
      await entered.promise
      sm.serializeState()
      assert.ok(sm._persistence._pending, 'another snapshot is waiting behind the failed write')
      gate.resolve({ result: 'failed', error: new Error('held write failed') })
      assert.equal((await actionResult).ok, false)
      await sm._persistence.whenIdle()
      const saved = readDisk(statePath).sessions.find(entry => entry.id === hex(1))
      assert.ok(saved, 'an action reported as failed keeps its original failure')
      assert.equal(!!saved.failedRestore.acknowledged, false)
      assert.equal(!!sm._failedRestores.get(hex(1)).acknowledged, false)
    })

    it(`${action} rejects a published write with an unconfirmed durability caveat`, async () => {
      const { sm, statePath } = bootDaemon([parkedEntry(0)])
      const real = sm._persistence._writer
      let first = true
      sm._persistence._writer = request => {
        const ack = real(request)
        if (!first) return ack
        first = false
        return { ...ack, durabilityUnconfirmed: 'directory fsync unavailable' }
      }
      assert.equal((await sm[action]({ sessionId: hex(1) })).ok, false)
      await sm._persistence.whenIdle()
      const saved = readDisk(statePath).sessions.find(entry => entry.id === hex(1))
      assert.ok(saved)
      assert.equal(!!saved.failedRestore.acknowledged, false)
    })

    it(`${action} corrects an unconfirmed write after its late publication`, async () => {
      const { sm, statePath } = bootDaemon([parkedEntry(0)])
      const real = sm._persistence._writer
      let acknowledge
      let entered
      const writing = new Promise(resolve => { entered = resolve })
      const timers = []
      const oldSetTimeout = sm._persistence._setTimeout
      sm._persistence._setTimeout = callback => { timers.push(callback); return { unref() {} } }
      sm._persistence._writer = request => {
        entered()
        return new Promise(resolve => { acknowledge = () => resolve(real(request)) })
      }
      const result = sm[action]({ sessionId: hex(1) })
      await writing
      timers[0]()
      assert.equal((await result).ok, false)
      assert.equal(sm._failedRestores.has(hex(1)), true)
      assert.equal(!!sm._failedRestores.get(hex(1)).acknowledged, false)
      sm._persistence._writer = real
      sm._persistence._setTimeout = oldSetTimeout
      acknowledge()
      await sm._persistence.whenIdle()
      const saved = readDisk(statePath).sessions.find(entry => entry.id === hex(1))
      assert.ok(saved, 'late publication must not remove the restored failure')
      assert.equal(!!saved.failedRestore.acknowledged, false)
    })
  }

  it('a failed state write after a discard schedules a retry write', async () => {
    const { sm } = bootDaemon([parkedEntry(0)])
    sm._flushPersist = () => false
    let scheduled = 0
    sm._schedulePersist = () => { scheduled++ }
    assert.equal((await sm.discardFailedRestores({ sessionId: hex(1) })).code, 'FAILED_RESTORE_PERSIST_FAILED')
    assert.equal(scheduled, 1, 'a debounced retry write is scheduled')
  })

  it('a repeat acknowledge after a failed state write attempts the write again', async () => {
    const { sm } = bootDaemon([parkedEntry(0)])
    let writes = 0
    sm._flushPersist = () => { writes++; return false }
    assert.equal((await sm.acknowledgeFailedRestores({ sessionId: hex(1) })).code, 'FAILED_RESTORE_PERSIST_FAILED')
    assert.equal((await sm.acknowledgeFailedRestores({ sessionId: hex(1) })).code, 'FAILED_RESTORE_PERSIST_FAILED')
    assert.equal(writes, 2)
  })

  describe('bulk discard and entries the archive keeps', () => {
    // Incompressible history: the gzipped record is well over the 10 KB cap below.
    const bigEntry = (i) => parkedEntry(i, { extra: { history: Array.from({ length: 8 }, () => ({ type: 'message', messageType: 'user_input', content: randomBytes(4096).toString('hex') })) } })
    const mixed = () => [...Array.from({ length: 25 }, (_, i) => bigEntry(i)), ...Array.from({ length: 5 }, (_, i) => parkedEntry(25 + i))]
    const boot = () => {
      const booted = bootDaemon(mixed(), { sessionArchive: { enabled: true, maxMegabytes: 0.01 } })
      booted.sm._discardClock = () => 0 // the count cap is under test, not the time budget
      return booted
    }

    it('stops bulk at archive_full and keeps every unprocessed entry for a later explicit choice', async () => {
      const { sm } = boot()
      let asked = []
      const real = sm._sessionArchive.archiveOutcome.bind(sm._sessionArchive)
      sm._sessionArchive.archiveOutcome = (saved, reason, options) => { asked.push(saved.id); return real(saved, reason, options) }
      const first = (await sm.discardFailedRestores({ all: true }))
      assert.deepEqual(first, { ...first, ok: false, count: 0, kept: 30, remaining: 0, code: 'FAILED_RESTORE_ARCHIVE_FULL', reason: 'archive_full' })
      assert.equal(asked.length, 1, 'full stops the bulk immediately')
      const second = (await sm.discardFailedRestores({ all: true }))
      assert.equal(second.reason, 'archive_full')
      assert.equal(asked.length, 2, 'capacity can be retried, but never bypassed')
      assert.equal(sm.getFailedRestores().length, 30)
      assert.doesNotThrow(() => ServerFailedRestoreActionResultSchema.parse({ type: 'failed_restore_action_result', ...second }))
      asked = []
      assert.equal((await sm.discardFailedRestores({ sessionId: hex(26) })).count, 1, 'an explicitly selected smaller record can still fit')
      assert.equal(asked.length, 1)
    })

    it('a single-session discard always retries the archive', async () => {
      const { sm } = boot()
      await sm.discardFailedRestores({ all: true })
      let asked = 0
      const real = sm._sessionArchive.archiveOutcome.bind(sm._sessionArchive)
      sm._sessionArchive.archiveOutcome = (saved, reason, options) => { asked++; return real(saved, reason, options) }
      assert.equal((await sm.discardFailedRestores({ sessionId: hex(1) })).code, 'FAILED_RESTORE_ARCHIVE_FULL')
      assert.equal(asked, 1)
    })

    it('stops starting archive work once the time budget is spent, always attempting at least one', async () => {
      const { sm } = bootDaemon(Array.from({ length: 6 }, (_, i) => parkedEntry(i)))
      let t = 0
      sm._discardClock = () => { t += 100; return t }
      const result = (await sm.discardFailedRestores({ all: true }))
      // Clock reads: start=100; each later check advances 100 ms, so entries are
      // started while elapsed < 250: the first (forced) plus two more.
      assert.ok(result.count >= 1 && result.count < 6, `partial batch, got ${result.count}`)
      assert.equal(result.count + result.remaining, 6)
      sm._discardClock = () => 0
      assert.deepEqual((await sm.discardFailedRestores({ all: true })), { ok: true, count: result.remaining, kept: 0, remaining: 0 })
    })

    it('attempts one entry even when the budget is already spent', async () => {
      const { sm } = bootDaemon(Array.from({ length: 3 }, (_, i) => parkedEntry(i)))
      let t = 0
      sm._discardClock = () => { t += 10_000; return t }
      assert.deepEqual((await sm.discardFailedRestores({ all: true })), { ok: true, count: 1, kept: 0, remaining: 2 })
    })
  })
})
