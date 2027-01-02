import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'

describe('save verification across shutdown', () => {
  let dir, stateFile, manager

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-shutdown-save-'))
    stateFile = join(dir, 'state.json')
    manager = new SessionManager({ skipPreflight: true, stateFilePath: stateFile })
    const session = new EventEmitter()
    session.destroy = () => {}
    manager._sessions.set('s1', { session, type: 'cli', name: 'Before shutdown', cwd: dir })
  })

  afterEach(() => {
    manager.destroyAll()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reports true for an ordinary save and writes the current session', async () => {
    assert.equal(await manager._flushPersistOrWarn('s1'), true)
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(state.sessions[0].id, 's1')
    assert.equal(state.sessions[0].name, 'Before shutdown')
  })

  for (const path of ['flush', 'native-resume callback']) {
    it(`reports false for a skipped ${path} save after shutdown`, async (t) => {
      // Capture the same callback supplied as nativeResumePersist by createSession.
      const save = path === 'flush'
        ? () => manager._flushPersist()
        : () => manager._flushPersistOrWarn('s1')
      const failures = []
      manager.on('session_persist_failed', (event) => failures.push(event))
      manager.destroyAll()
      const before = readFileSync(stateFile, 'utf8')
      assert.equal(JSON.parse(before).sessions[0].id, 's1', 'shutdown saved the live session')
      const generation = manager._persistence._writeSeq
      let serializerResult
      const serialize = manager.serializeState.bind(manager)
      t.mock.method(manager, 'serializeState', (...args) => {
        serializerResult = serialize(...args)
        return serializerResult
      })

      const saved = await save()
      const unchanged = readFileSync(stateFile, 'utf8') === before
      const writes = manager._persistence._writeSeq - generation
      t.diagnostic(JSON.stringify({ destroying: manager._destroying, serializerResult, saved, unchanged, writes }))
      assert.equal(serializerResult, null, 'serializer skipped the save during shutdown')
      assert.equal(unchanged, true, 'the final shutdown snapshot survives')
      assert.equal(writes, 0, 'verification did not write any state')
      assert.equal(saved, false, 'a skipped save must not satisfy strict true verification')
      assert.equal(failures.length, 0, 'an intentional shutdown skip is not reported as a persist failure')
    })
  }
})
