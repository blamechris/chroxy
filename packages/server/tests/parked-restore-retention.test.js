import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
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

function remove(method, saved) {
  return method === 'prune'
    ? sm._pruneStaleFailedRestores()
    : sm.discardFailedRestores({ sessionId: saved.id })
}

for (const method of ['discard', 'prune']) {
  describe(`${method} archive-ready history (A)`, () => {
    for (const status of ['failed', 'skipped']) {
      it(`keeps a pending user message with empty history when the archive ${status}`, () => {
        const archive = setup({ enabled: status !== 'skipped' })
        if (status === 'failed') archive._writeFile = () => { throw new Error('fixture write failure') }
        const saved = park(1, { history: [], pendingFollowUps: [{ id: 'pending-user', text: 'only queued copy' }] })
        const observed = []
        const real = archive.archiveOutcome.bind(archive)
        archive.archiveOutcome = (ready, reason) => { observed.push(ready); return real(ready, reason) }
        const result = remove(method, saved)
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
      it(`keeps history when duplicate means ${missing}`, () => {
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
        const result = remove(method, saved)
        assert.equal(method === 'prune' ? result : result.count, 0, 'no retained readable copy')
        if (method === 'discard') {
          assert.equal(result.kept, 1)
          assert.equal(result.code, 'FAILED_RESTORE_ARCHIVE_SKIPPED')
        }
        assert.equal(sm._failedRestores.has(saved.id), true)
        assert.equal(sm.getFailedRestoreHistory(saved.id).entries[0].content, 'preserved 1')
      })
    }

    it('keeps a newly written copy that expires in the post-write retention sweep', () => {
      const archive = setup({ maxAgeDays: 1 })
      const saved = park()
      let now = Date.now()
      archive._now = () => now
      const real = archive.archiveOutcome.bind(archive)
      archive.archiveOutcome = (ready, reason) => {
        const outcome = real(ready, reason)
        assert.equal(outcome.status, 'archived')
        now += 2 * 86400000
        return outcome
      }
      const result = remove(method, saved)
      assert.equal(method === 'prune' ? result : result.count, 0, 'write success is not proof of retention')
      assert.equal(sm._failedRestores.has(saved.id), true)
      assert.equal(archive.list().length, 0)
    })

    it('removes a parked entry when a retained record is readable after reopening the archive', async () => {
      setup()
      const saved = park()
      const result = remove(method, saved)
      assert.equal(method === 'prune' ? result : result.count, 1)
      assert.equal(sm._failedRestores.has(saved.id), false)
      const reopened = new SessionArchive({ dir: join(dir, 'archive') })
      assert.equal(reopened.hasRetainedSnapshot(saved), true)
      const [row] = reopened.list()
      const page = await reopened.getHistoryPage(row.archiveId)
      assert.equal(page.entries[0].content, 'preserved 1')
    })

    it('keeps the source evicted by a later write with maxEntries 1', async () => {
      const archive = setup({ maxEntries: 1 })
      const first = park(1)
      const second = park(2)
      const result = method === 'prune' ? sm._pruneStaleFailedRestores() : sm.discardFailedRestores({ all: true })
      assert.equal(method === 'prune' ? result : result.count, 1, 'only the final retained archive counts')
      if (method === 'discard') {
        assert.equal(result.kept, 1)
        assert.equal(result.ok, false)
        assert.equal(result.code, 'FAILED_RESTORE_ARCHIVE_SKIPPED')
      }
      assert.deepEqual([...sm._failedRestores.keys()], [first.id], 'evicted source stays parked')
      assert.equal(archive.hasRetainedSnapshot(first), false)
      assert.equal(archive.hasRetainedSnapshot(second), true)
      assert.equal(archive.retentionPolicy().maxEntries, 1, 'retention policy is unchanged')
      const [row] = archive.list()
      assert.equal((await archive.getHistoryPage(row.archiveId)).entries[0].content, 'preserved 2')
      sm._flushPersist()
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sessions.map(s => s.id), [first.id])
    })
  })
}
