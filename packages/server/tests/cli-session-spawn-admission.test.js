import { after, afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { waitFor } from './test-helpers.js'

if (typeof mock.module !== 'function') {
  describe('CLI child spawn admission (#7822)', () => {
    it('skipped: mock.module requires --experimental-test-module-mocks', (t) => {
      t.skip('re-run with --experimental-test-module-mocks')
    })
  })
} else {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-cli-spawn-admission-'))
  after(() => rmSync(root, { recursive: true, force: true }))

  let resolvedBinary = process.execPath
  const realResolver = await import('../src/utils/resolve-binary.js')
  mock.module('../src/utils/resolve-binary.js', {
    namedExports: {
      ...realResolver,
      resolveBinary: () => resolvedBinary,
    },
  })
  const { CliSession } = await import('../src/cli-session.js')
  const sessions = []
  const childCloseObservations = new Map()

  afterEach(async () => {
    for (const session of sessions.splice(0)) {
      await destroyAndWaitForChildClose(session)
    }
  })

  function createSession() {
    const session = new CliSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._scheduleRespawn = () => {}
    sessions.push(session)
    return session
  }

  function observeChildClose(session) {
    const child = session._child
    const observation = { child, closed: child == null }
    child?.once('close', () => {
      observation.closed = true
    })
    childCloseObservations.set(session, observation)
  }

  async function destroyAndWaitForChildClose(session) {
    const observation = childCloseObservations.get(session)
    session.destroy()
    if (observation?.child) {
      await waitFor(() => observation.closed, {
        timeoutMs: 5000,
        label: 'CLI fixture child close',
      })
    }
    const childClosed = observation?.closed ?? true
    childCloseObservations.delete(session)
    return childClosed
  }

  describe('CLI child spawn admission (#7822)', () => {
    it('keeps startup input queued when the executable fails before spawn', async () => {
      resolvedBinary = join(root, 'definitely-missing-cli')
      const session = createSession()
      const errors = []
      const admissions = []
      session.on('error', (error) => errors.push(error))
      session.enqueueOutgoingMessage({
        prompt: 'queued while starting',
        attachments: [],
        sendOptions: { onInputAdmission: (admission) => admissions.push(admission) },
      })

      session._spawnPersistentProcess([])
      observeChildClose(session)
      assert.equal(session._processReady, false, 'spawn() return is not readiness proof')
      await waitFor(() => errors.length === 1, { label: 'missing CLI child error' })

      assert.equal(session._processReady, false)
      assert.equal(session._outgoingQueue.length, 1, 'failed child must not drain startup input')
      assert.deepEqual(admissions, [], 'failed child must not claim input admission')
      assert.equal(
        await destroyAndWaitForChildClose(session),
        true,
        'failed-spawn child closes before temp cwd teardown',
      )
    })

    it('marks ready and drains startup input after an actual child spawn', async () => {
      resolvedBinary = process.execPath
      const session = createSession()
      const admissions = []
      const confirmations = []
      session.on('error', () => {})
      session.on('ready', (_data, info) => confirmations.push(info?.startupConfirmed !== false))
      session.enqueueOutgoingMessage({
        prompt: 'queued while starting',
        attachments: [],
        sendOptions: { onInputAdmission: (admission) => admissions.push(admission) },
      })

      session._spawnPersistentProcess([])
      observeChildClose(session)
      assert.equal(session._processReady, false, 'readiness waits for the child spawn event')
      await waitFor(() => session._processReady && admissions.length === 1, {
        label: 'spawned CLI child admission',
      })

      assert.equal(session._outgoingQueue.length, 0)
      assert.deepEqual(admissions, [{ status: 'accepted', delivery: 'dispatch_started' }])
      assert.deepEqual(confirmations, [false], 'OS spawn is client readiness, not proof of resume')
      session._handleEvent({ type: 'system', subtype: 'init', session_id: 'fixture-cli-conversation' })
      assert.deepEqual(confirmations, [false, true], 'Claude init confirms provider readiness')
      assert.equal(
        await destroyAndWaitForChildClose(session),
        true,
        'spawned child closes before temp cwd teardown',
      )
    })
  })
}
