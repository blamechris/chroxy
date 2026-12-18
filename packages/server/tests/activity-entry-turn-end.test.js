import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { ServerActivityDeltaSchema, isTurnTerminationReason, wasStoppedByUser } from '@chroxy/protocol'
import { CliSession } from '../src/cli-session.js'

/**
 * #9816, through a real turn end: a tool call running when the turn ends. A
 * person's Stop ends its activity entry `done`; the child dying ends it `failed`
 * (so the session rollup still counts it). Both carry the reason.
 */

function createMockChild() {
  const child = new EventEmitter()
  child.stdin = new Writable({ write(_c, _e, cb) { cb() } })
  child.stdout = new Readable({ read() {} })
  child.stderr = new Readable({ read() {} })
  child.pid = 12345
  child.kill = mock.fn(() => true)
  child.killed = false
  return child
}

describe('CliSession: the activity entry of a call cut off by a turn end (#9816)', () => {
  let session
  let ended

  beforeEach(async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    session = new CliSession({ cwd: '/tmp' })
    session._processReady = true
    session._child = createMockChild()
    ended = []
    session.on('activity_delta', (d) => { if (d.op === 'ended') ended.push(d) })
    session.on('error', () => {})
    await session.sendMessage('run a command')
    session._trackToolStart('tu-bash', 'Bash')
    session.emit('tool_start', { toolUseId: 'tu-bash', tool: 'Bash' })
  })

  afterEach(() => {
    mock.timers.reset()
    session.removeAllListeners()
  })

  it('Stop ends the entry done with user_stop', () => {
    session.interrupt()
    session._handleChildClose(130)
    assert.equal(ended.length, 1)
    const parsed = ServerActivityDeltaSchema.safeParse({ type: 'activity_delta', ...ended[0] })
    assert.equal(parsed.success, true)
    assert.equal(parsed.data.entry.status, 'done')
    assert.equal(parsed.data.entry.terminatedReason, 'user_stop')
  })

  it('the child dying without a Stop ends the entry failed with the reason', () => {
    session._handleChildClose(1)
    assert.equal(ended.length, 1)
    const entry = ended[0].entry
    assert.equal(entry.status, 'failed')
    assert.ok(isTurnTerminationReason(entry.terminatedReason), `a known reason, got ${entry.terminatedReason}`)
    assert.equal(wasStoppedByUser(entry.terminatedReason), false)
  })
})
