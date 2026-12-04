import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager } from '../src/session-manager.js'
import { SdkSession } from '../src/sdk-session.js'
import { sendHistoryEntry } from '../src/ws-history.js'

/**
 * #9014 -- a provider that streams a tool's input as a `tool_input_delta` but
 * never TRACKS the tool (BYOK / anthropicCompatible) left its `tool_start`
 * history entry at `input: null`, so a replay (session switch, reload) of a
 * still-running tool showed the card without its input summary.
 *
 * `_recordToolInput` only reaches history for a tracked tool (#8371). The
 * delta is the one signal every provider shares, so the session manager folds
 * a complete (already sanitised) delta into the matching `tool_start` entry.
 *
 * The emitter here is a bare SdkSession whose tool is deliberately NOT
 * tracked, emitting exactly the frames BYOK emits: `tool_start` with
 * `input: null`, then one `tool_input_delta` carrying the sanitised JSON.
 */

let tmpRoot
beforeEach(() => { tmpRoot = mkdtempSync(join(tmpdir(), 'tool-input-delta-replay-')) })
afterEach(() => { rmSync(tmpRoot, { recursive: true, force: true }) })

function build() {
  // #4633: temp stateFilePath, always.
  const manager = new SessionManager({
    skipPreflight: true,
    maxSessions: 5,
    stateFilePath: join(tmpRoot, 'state.json'),
  })
  const session = new SdkSession({ cwd: '/tmp', stateFilePath: join(tmpRoot, 'sdk-state.json') })
  manager._sessions.set('s1', { session, name: 'Work', cwd: '/tmp', createdAt: Date.now() })
  manager._wireSessionEvents('s1', session)
  return { manager, session }
}

function startUntracked(session, id = 'toolu_b1') {
  session.emit('tool_start', { messageId: id, toolUseId: id, tool: 'Bash', input: null })
}

function replayFrames(manager) {
  const sent = []
  for (const entry of manager._history.getHistory('s1')) {
    sendHistoryEntry((_ws, payload) => sent.push(payload), null, 's1', entry, null)
  }
  return sent
}

const startEntry = (manager, id = 'toolu_b1') =>
  manager._history.getHistory('s1').find((e) => e.type === 'tool_start' && e.toolUseId === id)

describe('an untracked tool keeps its INPUT across a replay (#9014)', () => {
  it('a replay after the tool_input_delta carries the input on the tool_start frame', () => {
    const { manager, session } = build()
    startUntracked(session)
    assert.equal(replayFrames(manager).find((f) => f.type === 'tool_start').input, null, 'before the delta: still null')

    session.emit('tool_input_delta', { messageId: 'toolu_b1', toolUseId: 'toolu_b1', partialJson: JSON.stringify({ command: 'echo hi' }) })

    const frames = replayFrames(manager)
    assert.deepEqual(frames.find((f) => f.type === 'tool_start').input, { command: 'echo hi' })
    assert.equal(frames.some((f) => f.type === 'tool_result'), false, 'no result yet: a replay DURING the tool')
  })

  it('positive control: the live delta is still forwarded to clients unchanged', () => {
    const { session, manager } = build()
    const seen = []
    manager.on('session_event', (e) => { if (e.event === 'tool_input_delta') seen.push(e.data) })
    startUntracked(session)
    const delta = { messageId: 'toolu_b1', toolUseId: 'toolu_b1', partialJson: '{"command":"echo hi"}' }
    session.emit('tool_input_delta', delta)
    assert.deepEqual(seen, [delta])
  })

  it('adds no history entry of its own', () => {
    const { manager, session } = build()
    startUntracked(session)
    const before = manager._history.getHistory('s1').length
    session.emit('tool_input_delta', { messageId: 'toolu_b1', toolUseId: 'toolu_b1', partialJson: '{"command":"ls"}' })
    assert.equal(manager._history.getHistory('s1').length, before)
  })

  it('an incomplete / non-object / unmatched delta leaves the entry alone', () => {
    const { manager, session } = build()
    startUntracked(session)
    for (const partialJson of ['{"command":"ec', '"just a string"', '[1,2]', 'null', '', 42, undefined]) {
      session.emit('tool_input_delta', { messageId: 'toolu_b1', toolUseId: 'toolu_b1', partialJson })
    }
    session.emit('tool_input_delta', { messageId: 'x', toolUseId: 'toolu_other', partialJson: '{"command":"ls"}' })
    session.emit('tool_input_delta', { messageId: 'x', partialJson: '{"command":"ls"}' })
    assert.equal(startEntry(manager).input, null)
  })

  it('a delta larger than any sanitised input is not folded into history', () => {
    const { manager, session } = build()
    startUntracked(session)
    const partialJson = JSON.stringify({ command: 'x'.repeat(20 * 1024) })
    session.emit('tool_input_delta', { messageId: 'toolu_b1', toolUseId: 'toolu_b1', partialJson })
    assert.equal(startEntry(manager).input, null)
  })

  it('the later tool_result input still wins over the delta backfill', () => {
    const { manager, session } = build()
    startUntracked(session)
    session.emit('tool_input_delta', { messageId: 'toolu_b1', toolUseId: 'toolu_b1', partialJson: '{"command":"early"}' })
    session.emit('tool_result', { toolUseId: 'toolu_b1', result: 'done', truncated: false, input: { command: 'final' } })
    assert.deepEqual(startEntry(manager).input, { command: 'final' })
  })
})
