import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { SessionManager } from '../src/session-manager.js'
import { writeFileRestricted } from '../src/platform.js'
import { SessionArchive } from '../src/session-archive.js'

let dir
let sm
afterEach(async () => {
  if (sm) {
    await sm._sessionArchive.whenIdle()
    sm.destroyAll()
    sm = null
  }
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function setup(options = {}) {
  dir = mkdtempSync(join(tmpdir(), 'chroxy-parked-copy-'))
  sm = new SessionManager({ stateFilePath: join(dir, 'state.json'), sessionArchive: options })
  sm._discardClock = () => 0
  return sm._sessionArchive
}

function park(n = 1, extra = {}) {
  const id = n.toString(16).padStart(32, '0')
  const saved = {
    id, name: `Parked ${n}`, provider: 'codex', cwd: dir,
    lastActivityAt: Date.now() - 40 * 86400000,
    history: [{ type: 'message', messageType: 'user_input', content: `preserved ${n}` }],
    ...extra,
  }
  sm._failedRestores.set(id, { saved, failureId: id, error: Object.assign(new Error('no locator'), { code: 'CODEX_NATIVE_LOCATOR_MISSING' }) })
  sm._flushPersist()
  return saved
}

async function remove(method, saved) {
  return method === 'prune'
    ? sm._pruneStaleFailedRestores()
    : (await sm.discardFailedRestores({ sessionId: saved.id }))
}

for (const method of ['discard', 'prune']) {
  describe(`${method} archive-ready history (A)`, () => {
    for (const status of ['failed', 'skipped']) {
      it(`keeps a pending user message with empty history when the archive ${status}`, async () => {
        const archive = setup({ enabled: status !== 'skipped' })
        if (status === 'failed') archive._writeFile = () => { throw new Error('fixture write failure') }
        const saved = park(1, { history: [], pendingFollowUps: [{ id: 'pending-user', text: 'only queued copy' }] })
        const observed = []
        const real = archive.archiveOutcome.bind(archive)
        archive.archiveOutcome = (ready, reason, options) => { observed.push(ready); return real(ready, reason, options) }
        const result = (await remove(method, saved))
        assert.equal(method === 'prune' ? result : result.count, 0, 'the only queued copy must not be dropped')
        assert.equal(sm._failedRestores.has(saved.id), true)
        assert.equal(observed.length, 1, 'prepare and archive once')
        assert.equal(observed[0].history[0].content, 'only queued copy')
        assert.equal(observed[0].history[0].notSentReason, 'daemon_restarted')
        assert.deepEqual(saved.history, [], 'keep the original retry payload untouched')
        assert.equal(sm.getFailedRestoreHistory(saved.id).entries[0].content, 'only queued copy')
        sm._flushPersist()
        const onDisk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sessions
        assert.equal(onDisk[0].pendingFollowUps[0].text, 'only queued copy')
      })
    }
  })

  describe(`${method} retained archive copies (B)`, () => {
    for (const missing of ['tombstone', 'pending', 'missing file', 'corrupt file']) {
      it(`writes a separate copy when ordinary dedupe means ${missing}, unless busy`, async () => {
        const archive = setup()
        const saved = park()
        if (missing === 'pending') {
          assert.equal(archive.enqueue(saved).status, 'queued')
        } else {
          const { meta } = archive.archiveOutcome(saved)
          if (missing === 'tombstone') archive.delete(meta.archiveId)
          if (missing === 'missing file') rmSync(join(dir, 'archive', `${meta.archiveId}.json.gz`))
          if (missing === 'corrupt file') writeFileSync(join(dir, 'archive', `${meta.archiveId}.json.gz`), 'not a record')
        }
        assert.equal(archive.archiveOutcome(saved).status, 'duplicate', 'dedupe alone is insufficient')
        const result = (await remove(method, saved))
        const busy = missing === 'pending'
        assert.equal(method === 'prune' ? result : result.count, busy ? 0 : 1)
        if (method === 'discard' && busy) {
          assert.equal(result.kept, 1)
          assert.equal(result.reason, 'archive_busy')
        }
        assert.equal(sm._failedRestores.has(saved.id), busy)
        if (!busy) {
          const row = archive.list().find(row => archive.hasRetainedSnapshot(saved, row.archiveId))
          assert.ok(row, 'a new complete strictly confirmed copy exists')
          assert.equal((await archive.getHistoryPage(row.archiveId)).entries[0].content, 'preserved 1')
        }
      })
    }

    it('keeps a newly written copy that expires in the post-write retention sweep', async () => {
      const archive = setup({ maxAgeDays: 1 })
      const saved = park()
      let now = Date.now()
      archive._now = () => now
      const real = archive.archiveOutcome.bind(archive)
      archive.archiveOutcome = (ready, reason, options) => {
        const outcome = real(ready, reason, options)
        assert.equal(outcome.status, 'archived')
        now += 2 * 86400000
        return outcome
      }
      const result = (await remove(method, saved))
      assert.equal(method === 'prune' ? result : result.count, 0, 'write success is not proof of retention')
      assert.equal(sm._failedRestores.has(saved.id), true)
      assert.equal(archive.list().length, 0)
    })

    it('removes a parked entry when a retained record is readable after reopening the archive', async () => {
      setup()
      const saved = park()
      const result = (await remove(method, saved))
      assert.equal(method === 'prune' ? result : result.count, 1)
      assert.equal(sm._failedRestores.has(saved.id), false)
      const reopened = new SessionArchive({ dir: join(dir, 'archive') })
      assert.equal(reopened.hasRetainedSnapshot(saved), true)
      const [row] = reopened.list()
      const page = await reopened.getHistoryPage(row.archiveId)
      assert.equal(page.entries[0].content, 'preserved 1')
    })

    it('keeps the second source without evicting the first copy with maxEntries 1', async () => {
      const archive = setup({ maxEntries: 1 })
      const first = park(1)
      const second = park(2)
      const result = method === 'prune' ? sm._pruneStaleFailedRestores() : (await sm.discardFailedRestores({ all: true }))
      assert.equal(method === 'prune' ? result : result.count, 1, 'only the final retained archive counts')
      if (method === 'discard') {
        assert.equal(result.kept, 1)
        assert.equal(result.ok, false)
        assert.equal(result.reason, 'archive_full')
      }
      assert.deepEqual([...sm._failedRestores.keys()], [second.id], 'capacity never evicts a previous copy')
      assert.equal(archive.hasRetainedSnapshot(first), true)
      assert.equal(archive.hasRetainedSnapshot(second), false)
      assert.equal(archive.retentionPolicy().maxEntries, 1, 'retention policy is unchanged')
      const [row] = archive.list()
      assert.equal((await archive.getHistoryPage(row.archiveId)).entries[0].content, 'preserved 1')
      sm._flushPersist()
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sessions.map(s => s.id), [second.id])
    })
  })
}

// Boot must exercise persistence's staleSessions split, not just the TTL helper.
for (const status of ['failed', 'skipped']) {
  it(`boot TTL keeps an already parked source when archiving is ${status}`, () => {
    const archive = setup({ enabled: status !== 'skipped' })
    const saved = park()
    if (status === 'failed') archive._writeFile = () => { throw new Error('fixture write failure') }
    sm._failedRestores.clear()
    sm.restoreState()
    assert.equal(sm._failedRestores.has(saved.id), true, 'boot must keep the only history copy')
    assert.equal(sm.getFailedRestoreHistory(saved.id).entries[0].content, 'preserved 1')
    sm._flushPersist()
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sessions[0].id, saved.id)
  })
}

it('two bulk requests never evict an archive whose parked source was removed', async () => {
  const archive = setup({ maxEntries: 25 })
  const saved = Array.from({ length: 26 }, (_, i) => park(i + 1))
  const first = (await sm.discardFailedRestores({ all: true }))
  assert.equal(first.ok, true)
  assert.equal(first.count, 25)
  assert.equal(first.remaining, 1)
  const second = (await sm.discardFailedRestores({ all: true }))
  assert.equal(second.count, 0, 'the 26th write cannot evict an earlier batch')
  assert.equal(second.kept, 1)
  assert.equal(second.reason, 'archive_full')
  assert.equal(sm._failedRestores.has(saved[25].id), true)
  for (const source of saved.slice(0, 25)) assert.equal(archive.hasRetainedSnapshot(source), true)
  const reopened = new SessionArchive({ dir: join(dir, 'archive'), maxEntries: 25 })
  for (const source of saved.slice(0, 25)) assert.equal(reopened.hasRetainedSnapshot(source), true)
  assert.equal((await reopened.getHistoryPage(reopened.list()[0].archiveId)).entries.length, 1)
})

for (const method of ['discard', 'prune', 'boot']) {
  for (const failure of ['unconfirmed', 'throw']) {
    it(`${method} keeps parked history after a ${failure} durable write`, async () => {
      const archive = setup()
      const saved = park()
      archive._writeFile = (path, bytes, options) => {
        const verdict = writeFileRestricted(path, bytes, options)
        if (path.endsWith('.json.gz')) {
          if (failure === 'throw') throw new Error('fixture after rename')
          return { durabilityUnconfirmed: 'fixture directory fsync failure' }
        }
        return verdict
      }
      if (method === 'boot') {
        sm._failedRestores.clear()
        sm.restoreState()
      } else {
        const result = (await remove(method, saved))
        assert.equal(method === 'prune' ? result : result.count, 0)
      }
      assert.equal(sm._failedRestores.has(saved.id), true, 'readable bytes alone are not confirmed durable')
      assert.equal(archive.hasRetainedSnapshot(saved), false)
      assert.equal(sm.getFailedRestoreHistory(saved.id).entries[0].content, 'preserved 1')
      if (failure === 'throw') {
        // The failed attempt is removed; a retry must write and strictly
        // confirm a fresh copy before the parked source can be dropped.
        archive._index = null
        archive._writeFile = writeFileRestricted
        const retry = (await sm.discardFailedRestores({ sessionId: saved.id }))
        assert.equal(retry.count, 1)
        assert.equal(archive.hasRetainedSnapshot(saved), true)
        assert.equal(sm._failedRestores.has(saved.id), false)
      }
    })
  }
}

it('parked moves respect the byte cap without evicting an existing record', async () => {
  const archive = setup()
  const first = park(1)
  assert.equal((await sm.discardFailedRestores({ sessionId: first.id })).count, 1)
  archive._maxMegabytes = archive.list()[0].bytes / (1024 * 1024) + 0.000001
  const second = park(2)
  const result = (await sm.discardFailedRestores({ sessionId: second.id }))
  assert.equal(result.reason, 'archive_full')
  assert.equal(result.kept, 1)
  assert.equal(archive.hasRetainedSnapshot(first), true)
  assert.equal(sm._failedRestores.has(second.id), true)
})

it('an expiry during preparation refuses a parked move without writing or evicting', async () => {
  const archive = setup({ maxAgeDays: 1 })
  const saved = park()
  const prepare = archive._prepare.bind(archive)
  archive._prepare = (...args) => {
    const result = prepare(...args)
    archive._now = () => Date.now() + 2 * 86400000
    return result
  }
  const result = (await sm.discardFailedRestores({ sessionId: saved.id }))
  assert.equal(result.reason, 'archive_full')
  assert.equal(result.kept, 1)
  assert.equal(archive.list().length, 0)
  assert.equal(sm._failedRestores.has(saved.id), true)
})

function longHistory() {
  return Array.from({ length: 10 }, (_, i) => ({ type: 'message', messageType: 'user_input', content: `${i}: ${'history '.repeat(30)}` }))
}

for (const method of ['discard', 'prune', 'boot']) {
  it(`${method} keeps complete parked history when the record bound would omit oldest entries`, async () => {
    const archive = setup()
    archive._maxRecordBytes = 1400
    const saved = park(1, { history: longHistory() })
    if (method === 'boot') {
      sm._failedRestores.clear()
      sm.restoreState()
    } else {
      const result = (await remove(method, saved))
      assert.equal(method === 'prune' ? result : result.count, 0, 'truncation cannot permit removal')
      if (method === 'discard') {
        assert.equal(result.kept, 1)
        assert.equal(result.reason, 'archive_record_too_large')
        assert.equal((await sm.discardFailedRestores({ all: true })).reason, 'archive_record_too_large')
      }
    }
    assert.equal(sm._failedRestores.has(saved.id), true)
    assert.equal(sm.getFailedRestoreHistory(saved.id).entries.length, 10)
    assert.equal(archive._index.length, 0, 'a parked move must not write truncated history')
  })
}

it('a readable ordinary truncated archive is never preservation proof for a parked source', async () => {
  const archive = setup()
  archive._maxRecordBytes = 1400
  const saved = park(1, { history: longHistory() })
  const { status, meta } = archive.archiveOutcome(saved)
  assert.equal(status, 'archived', 'ordinary archive truncation stays supported')
  assert.ok(meta.omittedOldest > 0)
  const page = await archive.getHistoryPage(meta.archiveId)
  assert.equal(page.entries.length + meta.omittedOldest, 10)
  archive._index[0].omittedOldest = 0
  archive._index[0].historyLength = 10
  assert.equal(archive.hasRetainedSnapshot(saved), false, 'readable record metadata must also prove completeness')
  assert.equal((await sm.discardFailedRestores({ sessionId: saved.id })).count, 0)
  assert.equal(sm._failedRestores.has(saved.id), true)
})

for (const code of ['EINVAL', 'ENOTSUP', 'EPERM']) {
  for (const [stage, failedCall] of [['record file', 1], ['record directory', 2], ['index file', 3], ['index directory', 4]]) {
    it(`strict parked durability keeps the source on ${code} from ${stage} fsync`, { skip: process.platform === 'win32' && stage.endsWith('directory') }, async t => {
      const archive = setup()
      const saved = park()
      let calls = 0
      const targetCall = process.platform === 'win32' && stage === 'index file' ? 2 : failedCall
      const realFsync = fs.fsyncSync
      t.mock.method(fs, 'fsyncSync', fd => {
        if (++calls === targetCall) throw Object.assign(new Error('fixture sync unsupported'), { code })
        return realFsync(fd)
      })
      syncBuiltinESMExports()
      try {
        const result = (await sm.discardFailedRestores({ sessionId: saved.id }))
        assert.ok(calls >= targetCall, 'the real writer reached the failing syscall')
        assert.equal(result.count, 0, `${stage} fsync failure must keep the source`)
        assert.equal(result.kept, 1)
        assert.equal(result.code, 'FAILED_RESTORE_ARCHIVE_FAILED')
        assert.equal(sm._failedRestores.has(saved.id), true)
        assert.equal(archive.hasRetainedSnapshot(saved), false)
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      }
    })
  }
}

it('an explicit retry writes a fresh strictly confirmed complete copy before dropping the source', { skip: process.platform === 'win32' }, async t => {
  const archive = setup()
  const saved = park()
  let rejectSync = true
  let calls = 0
  const realFsync = fs.fsyncSync
  t.mock.method(fs, 'fsyncSync', fd => {
    calls++
    if (rejectSync && fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('fixture directory sync'), { code: 'EINVAL' })
    return realFsync(fd)
  })
  syncBuiltinESMExports()
  try {
    assert.equal((await sm.discardFailedRestores({ sessionId: saved.id })).count, 0)
    assert.equal(archive._index.length, 0, 'unconfirmed attempt releases its slot')
    const beforeRetry = calls
    assert.equal((await sm.discardFailedRestores({ sessionId: saved.id })).count, 0)
    assert.ok(calls > beforeRetry, 'a retry really attempts strict durability')
    assert.equal(archive._index.length, 0, 'another failed attempt also releases its slot')
    rejectSync = false
    const beforeSuccess = calls
    assert.equal((await sm.discardFailedRestores({ sessionId: saved.id })).count, 1)
    assert.ok(calls >= beforeSuccess + 2, 'retry syncs a new file and directory')
    assert.equal(archive._unconfirmedWrites.size, 0)
    assert.equal(archive._index.length, 1, 'only the confirmed copy remains')
    assert.equal(archive.hasRetainedSnapshot(saved, archive._index.at(-1).archiveId), true)
    assert.equal(sm._failedRestores.has(saved.id), false)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

for (const [stage, failedCall] of [['record file', 1], ['record directory', 2], ['index file', 3], ['index directory', 4]]) {
  it(`a parked retry uses the last archive slot after ${stage} confirmation fails once`, { skip: process.platform === 'win32' }, async t => {
    const archive = setup({ maxEntries: 2 })
    const unrelated = park(1)
    assert.equal((await sm.discardFailedRestores({ sessionId: unrelated.id })).count, 1)
    const [existing] = archive.list()
    const existingBytes = readFileSync(join(dir, 'archive', `${existing.archiveId}.json.gz`))
    const saved = park(2)
    let calls = 0
    let failedSync = false
    const realFsync = fs.fsyncSync
    t.mock.method(fs, 'fsyncSync', fd => {
      if (++calls === failedCall) {
        failedSync = true
        throw Object.assign(new Error(`fixture ${stage} sync`), { code: 'EINVAL' })
      }
      return realFsync(fd)
    })
    syncBuiltinESMExports()
    try {
      const failed = (await sm.discardFailedRestores({ sessionId: saved.id }))
      assert.equal(failedSync, true, 'confirmation reached the failing fsync')
      assert.equal(failed.count, 0)
      assert.equal(failed.code, 'FAILED_RESTORE_ARCHIVE_FAILED')
      assert.equal(sm._failedRestores.has(saved.id), true, 'source stays parked until confirmed')
      assert.equal(archive.hasRetainedSnapshot(saved), false)
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }

    const retry = (await sm.discardFailedRestores({ sessionId: saved.id }))
    assert.equal(retry.count, 1, 'the failed confirmation must not consume the last slot')
    assert.equal(retry.ok, true)
    assert.equal(sm._failedRestores.has(saved.id), false)
    const rows = archive.list()
    assert.equal(rows.length, 2)
    assert.equal(rows.filter(row => row.sessionId === saved.id).length, 1, 'exactly one archived copy')
    assert.equal(archive.hasRetainedSnapshot(saved), true)
    assert.equal(archive.hasRetainedSnapshot(unrelated), true)
    assert.deepEqual(readFileSync(join(dir, 'archive', `${existing.archiveId}.json.gz`)), existingBytes, 'unrelated record is unchanged')
    assert.equal(fs.readdirSync(join(dir, 'archive')).filter(name => name.endsWith('.json.gz')).length, 2)
    const reopened = new SessionArchive({ dir: join(dir, 'archive'), maxEntries: 2 })
    assert.equal(reopened.list().length, 2)
    assert.equal(reopened.hasRetainedSnapshot(saved), true)
    assert.equal(reopened.hasRetainedSnapshot(unrelated), true)
  })
}

it('expired rows do not consume parked-move count or byte capacity', async () => {
  const archive = setup({ maxEntries: 1, maxAgeDays: 1 })
  const first = park(1)
  assert.equal((await sm.discardFailedRestores({ sessionId: first.id })).count, 1)
  const [expired] = archive._index
  archive._maxMegabytes = expired.bytes * 1.5 / (1024 * 1024)
  archive._now = () => expired.archivedAt + 2 * 86400000
  const second = park(2)
  assert.equal((await sm.discardFailedRestores({ sessionId: second.id })).count, 1)
  assert.equal(archive.hasRetainedSnapshot(second), true)
})

it('a live row without byte metadata counts as zero bytes in parked capacity', async () => {
  const archive = setup()
  const first = park(1)
  assert.equal((await sm.discardFailedRestores({ sessionId: first.id })).count, 1)
  delete archive._index[0].bytes
  const second = park(2)
  assert.equal((await sm.discardFailedRestores({ sessionId: second.id })).count, 1)
  assert.equal(archive.hasRetainedSnapshot(first), true)
})

it('an ordinary best-effort write still needs strict confirmation before replacing a parked source', async t => {
  const archive = setup()
  const saved = park()
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('fixture unsupported sync'), { code: 'EINVAL' }) })
  syncBuiltinESMExports()
  try {
    assert.equal(archive.archiveOutcome(saved).status, 'archived', 'ordinary write keeps best-effort behavior')
    assert.equal(archive.hasRetainedSnapshot(saved), false, 'best-effort durability cannot satisfy a parked move')
    assert.equal((await sm.discardFailedRestores({ sessionId: saved.id })).count, 0)
    assert.equal(sm._failedRestores.has(saved.id), true)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

it('an existing ordinary copy needs a strictly durable index before a parked move', async t => {
  const archive = setup()
  const saved = park()
  assert.equal(archive.archiveOutcome(saved).status, 'archived')
  let calls = 0
  const realFsync = fs.fsyncSync
  t.mock.method(fs, 'fsyncSync', fd => {
    // The fresh record and directory must sync before the new index temp file.
    if (++calls === (process.platform === 'win32' ? 2 : 3)) throw Object.assign(new Error('fixture index sync'), { code: 'EINVAL' })
    return realFsync(fd)
  })
  syncBuiltinESMExports()
  try {
    const result = (await sm.discardFailedRestores({ sessionId: saved.id }))
    assert.ok(calls >= (process.platform === 'win32' ? 2 : 3))
    assert.equal(result.count, 0)
    assert.equal(result.kept, 1)
    assert.equal(sm._failedRestores.has(saved.id), true)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

for (const method of ['discard', 'bulk', 'prune', 'boot']) {
  it(`${method} writes its own complete copy despite a newer front-trimmed archive`, async () => {
    const archive = setup()
    const older = { type: 'message', messageType: 'user_input', content: 'oldest source message' }
    const shared = { type: 'message', messageType: 'user_input', content: 'overlapping message' }
    const saved = park(1, { history: [older, shared] })
    const newer = archive.archiveOutcome({ ...saved, lastActivityAt: saved.lastActivityAt + 1,
      history: [shared, { ...shared, content: 'newer message' }] }).meta
    if (method === 'boot') { sm._failedRestores.clear(); sm.restoreState() }
    else if (method === 'bulk') (await sm.discardFailedRestores({ all: true }))
    else await remove(method, saved)
    assert.equal(sm._failedRestores.has(saved.id), false)
    const copies = archive.list().filter(row => row.archiveId !== newer.archiveId)
    assert.equal(copies.length, 1, 'a distinct source copy is required')
    assert.deepEqual((await archive.getHistoryPage(copies[0].archiveId)).entries, saved.history)
  })

  it(`${method} keeps the source on a history hash mismatch at read-back`, async () => {
    const archive = setup()
    const saved = park()
    assert.equal(archive.archiveOutcome(saved).status, 'archived', 'an existing exact copy cannot replace the new proof')
    archive._writeFile = (path, bytes, options) => {
      if (path.endsWith('.json.gz')) {
        const record = JSON.parse(gunzipSync(bytes))
        record.saved.history[0].content = 'different content with the same entry count'
        bytes = gzipSync(JSON.stringify(record))
      }
      return writeFileRestricted(path, bytes, options)
    }
    if (method === 'boot') { sm._failedRestores.clear(); sm.restoreState() }
    else {
      const result = method === 'bulk' ? (await sm.discardFailedRestores({ all: true })) : (await remove(method, saved))
      assert.equal(method === 'prune' ? result : result.count, 0)
      if (method !== 'prune') assert.equal(result.reason, 'archive_copy_mismatch')
    }
    assert.equal(sm._failedRestores.has(saved.id), true)
    assert.equal(sm.getFailedRestoreHistory(saved.id).entries[0].content, 'preserved 1')
  })

  it(`${method} refuses an archive_busy pending queue before writing any parked copy`, async () => {
    const archive = setup()
    const saved = park()
    const second = park(2)
    assert.equal(archive.enqueue({ ...saved, id: 'queued-session' }).status, 'queued')
    if (method === 'boot') { sm._failedRestores.clear(); sm.restoreState() }
    else {
      const result = method === 'bulk' ? (await sm.discardFailedRestores({ all: true })) : (await remove(method, saved))
      assert.equal(method === 'prune' ? result : result.count, 0)
      if (method !== 'prune') assert.equal(result.reason, 'archive_busy')
    }
    assert.equal(sm._failedRestores.has(saved.id), true)
    assert.equal(sm._failedRestores.has(second.id), true)
    assert.equal(archive._index.length, 0, 'bulk must stop without writing a later source')
    await archive.whenIdle()
    assert.equal(archive.list().length, 1, 'ordinary queued job still drains')
  })
}

it('ordinary queued writes never accumulate parked strict-write markers', async () => {
  const archive = setup()
  for (let i = 0; i < 4; i++) archive.enqueue(park(i + 1))
  await archive.whenIdle()
  assert.equal(archive.list().length, 4)
  assert.equal(archive._unconfirmedWrites.size, 0)
  assert.equal(archive._confirmedWrites.size, 0)
})

it('server batches retain a protected worktree while moving 26 ordinary rows', async () => {
  setup()
  const protectedSource = park(1, { worktreePath: '/fixture/protected-worktree' })
  for (let i = 2; i <= 27; i++) park(i)
  const first = (await sm.discardFailedRestores({ all: true }))
  assert.deepEqual(first, { ok: true, count: 25, kept: 1, remaining: 1 })
  const second = (await sm.discardFailedRestores({ all: true }))
  assert.deepEqual(second, { ok: true, count: 1, kept: 1, remaining: 0 })
  assert.deepEqual([...sm._failedRestores.keys()], [protectedSource.id])
})

it('boot TTL writes a fresh verified copy despite an existing tombstone', async () => {
  const archive = setup()
  const saved = park()
  const originalId = archive.archiveOutcome(saved).meta.archiveId
  archive.delete(originalId)
  sm._failedRestores.clear()
  sm.restoreState()
  assert.equal(sm._failedRestores.has(saved.id), false)
  const copies = archive.list()
  assert.equal(copies.length, 1)
  assert.notEqual(copies[0].archiveId, originalId)
  assert.deepEqual((await archive.getHistoryPage(copies[0].archiveId)).entries, saved.history)
})

describe('automatic archive capacity reason (#10293)', () => {
  const reason = saved => sm.getFailedRestores().find(row => row.sessionId === saved.id)?.automaticArchiveReason
  const marker = saved => sm.serializeState().sessions.find(row => row.id === saved.id)?.failedRestore

  it('marks only the attempted archive_full row, not protected, recent or unattempted rows', async () => {
    const archive = setup({ maxEntries: 1 })
    const existing = park(99)
    assert.equal((await sm.discardFailedRestores({ sessionId: existing.id })).count, 1)
    const protectedSource = park(1, { worktreePath: '/fixture/protected-worktree' })
    const recent = park(2, { lastActivityAt: Date.now() })
    const noTime = park(3, { lastActivityAt: null })
    const full = park(4)
    const unattempted = park(5)
    assert.equal(sm._pruneStaleFailedRestores(), 0)
    assert.equal(reason(full), 'archive_full')
    assert.equal(marker(full).automaticArchiveReason, 'archive_full')
    for (const saved of [protectedSource, recent, noTime, unattempted]) {
      assert.equal(reason(saved), undefined)
      assert.equal(Object.hasOwn(marker(saved), 'automaticArchiveReason'), false)
    }
    assert.equal(archive.hasRetainedSnapshot(existing), true, 'capacity does not evict')
  })

  for (const outcome of ['archive_busy', 'archive_record_too_large', 'failed', 'skipped', 'archive_copy_mismatch', 'duplicate']) {
    for (const previouslySet of [false, true]) {
      it(`${outcome} ${previouslySet ? 'clears' : 'does not set'} an automatic capacity reason`, () => {
        const archive = setup({ enabled: outcome !== 'skipped' })
        const saved = park()
        if (previouslySet) sm._failedRestores.get(saved.id).automaticArchiveReason = 'archive_full'
        if (outcome === 'archive_busy') assert.equal(archive.enqueue(saved).status, 'queued')
        if (outcome === 'archive_record_too_large') archive._maxRecordBytes = 1
        if (outcome === 'failed') archive._writeFile = () => { throw new Error('fixture failed write') }
        if (outcome === 'archive_copy_mismatch') archive.hasRetainedSnapshot = () => false
        if (outcome === 'duplicate') archive.archiveOutcome = () => ({ status: 'duplicate' })
        const observed = []
        const real = sm._archiveParkedCopy.bind(sm)
        sm._archiveParkedCopy = (...args) => {
          const result = real(...args)
          observed.push(result.status)
          return result
        }
        assert.equal(sm._pruneStaleFailedRestores(), 0)
        assert.deepEqual(observed, [outcome], 'the intended refusal really occurred')
        assert.equal(reason(saved), undefined)
        assert.equal(Object.hasOwn(sm._failedRestores.get(saved.id), 'automaticArchiveReason'), false)
        assert.equal(Object.hasOwn(marker(saved), 'automaticArchiveReason'), false)
      })
    }
  }

  it('survives serialization and a restart without another archive attempt', async () => {
    setup({ maxEntries: 1 })
    const existing = park(99)
    assert.equal((await sm.discardFailedRestores({ sessionId: existing.id })).count, 1)
    const saved = park()
    assert.equal(sm._pruneStaleFailedRestores(), 0)
    assert.equal(reason(saved), 'archive_full')
    const failureId = sm._failedRestores.get(saved.id).failureId
    // Still stale for the startup split, but not TTL-expired: boot must load
    // the persisted evidence rather than manufacture it with another attempt.
    saved.lastActivityAt = Date.now() - 2 * 86400000
    assert.equal((await sm._flushPersist()), true)
    const stateFilePath = join(dir, 'state.json')
    const persisted = JSON.parse(readFileSync(stateFilePath, 'utf8')).sessions[0].failedRestore
    assert.equal(persisted.failureId, failureId)
    assert.equal(persisted.automaticArchiveReason, 'archive_full')
    sm.destroyAll()
    sm = new SessionManager({ stateFilePath, sessionArchive: { maxEntries: 1 } })
    let attempts = 0
    sm._archiveParkedCopy = () => { attempts++; return { status: 'failed' } }
    sm.restoreState()
    assert.equal(attempts, 0)
    assert.equal(sm.getFailedRestores().length, 1)
    assert.equal(reason(saved), 'archive_full')
    assert.equal(sm.getFailedRestores()[0].failureId, failureId)
  })

  it('startup TTL records archive_full on an already parked entry', async () => {
    setup({ maxEntries: 1 })
    const existing = park(99)
    assert.equal((await sm.discardFailedRestores({ sessionId: existing.id })).count, 1)
    const saved = park()
    assert.equal(reason(saved), undefined)
    sm._failedRestores.clear()
    sm.restoreState()
    assert.equal(sm.getFailedRestores().length, 1)
    assert.equal(reason(saved), 'archive_full')
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sessions[0].failedRestore.automaticArchiveReason, 'archive_full')
  })

  it('a replacement failure generation clears the reason, even with the same error', () => {
    setup()
    const saved = park()
    sm._failedRestores.get(saved.id).automaticArchiveReason = 'archive_full'
    const serialized = sm.serializeState().sessions[0]
    const oldFailureId = serialized.failedRestore.failureId
    sm._registerFailedRestore(serialized, Object.assign(new Error('no locator'), { code: 'CODEX_NATIVE_LOCATOR_MISSING' }))
    assert.notEqual(sm.getFailedRestores()[0].failureId, oldFailureId)
    assert.equal(reason(saved), undefined)
    assert.equal(Object.hasOwn(marker(saved), 'automaticArchiveReason'), false)
  })

  for (const automaticArchiveReason of ['archive_full', 'unknown', undefined]) {
    it(`a changed boot failure clears persisted reason ${automaticArchiveReason}`, () => {
      setup()
      const saved = park()
      const serialized = sm.serializeState().sessions[0]
      serialized.failedRestore.automaticArchiveReason = automaticArchiveReason
      sm._registerFailedRestore(serialized, Object.assign(new Error('new failure'), { code: 'INVALID_DIRECTORY' }), { replay: true })
      assert.notEqual(sm.getFailedRestores()[0].failureId, serialized.failedRestore.failureId)
      assert.equal(reason(saved), undefined)
      assert.equal(Object.hasOwn(marker(saved), 'automaticArchiveReason'), false)
    })
  }

  it('ignores an unknown persisted reason on the same generation', () => {
    setup()
    const saved = park()
    const serialized = sm.serializeState().sessions[0]
    serialized.failedRestore.automaticArchiveReason = 'unknown'
    sm._registerFailedRestore(serialized, Object.assign(new Error('no locator'), { code: serialized.failedRestore.code }), { replay: true })
    assert.equal(sm.getFailedRestores()[0].failureId, serialized.failedRestore.failureId)
    assert.equal(reason(saved), undefined)
    assert.equal(Object.hasOwn(marker(saved), 'automaticArchiveReason'), false)
  })

  for (const method of ['prune', 'discard']) {
    it(`${method} removes the reason with the parked entry after a retained copy`, async () => {
      setup()
      const saved = park()
      sm._failedRestores.get(saved.id).automaticArchiveReason = 'archive_full'
      const result = (await remove(method, saved))
      assert.equal(method === 'prune' ? result : result.count, 1)
      assert.equal(sm._failedRestores.has(saved.id), false)
      assert.deepEqual(sm.getFailedRestores(), [])
      assert.deepEqual(sm.serializeState().sessions, [])
      // Reusing the session id must never resurrect the removed generation.
      sm._registerFailedRestore(saved, new Error('replacement'))
      assert.equal(reason(saved), undefined)
    })
  }

  it('explicit discard at capacity never sets an automatic reason', async () => {
    setup({ maxEntries: 1 })
    const existing = park(99)
    assert.equal((await sm.discardFailedRestores({ sessionId: existing.id })).count, 1)
    const saved = park()
    assert.equal((await sm.discardFailedRestores({ sessionId: saved.id })).reason, 'archive_full')
    assert.equal(reason(saved), undefined)
    assert.equal(Object.hasOwn(marker(saved), 'automaticArchiveReason'), false)
  })

  it('a later explicit discard with another outcome clears and persists the reason', async () => {
    const archive = setup()
    const saved = park()
    sm._failedRestores.get(saved.id).automaticArchiveReason = 'archive_full'
    archive._writeFile = () => { throw new Error('fixture failed write') }
    assert.equal((await sm.discardFailedRestores({ sessionId: saved.id })).count, 0)
    assert.equal(reason(saved), undefined)
    assert.ok(sm._persistTimer, 'a refused discard still schedules the changed metadata')
    assert.equal((await sm._flushPersist()), true)
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sessions[0].failedRestore, 'automaticArchiveReason'), false)
  })
})
