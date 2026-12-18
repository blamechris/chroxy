/**
 * #5160 — per-session activity registry (Control Room phase 1).
 *
 * Pins the behaviour the WS layer / store-core reducer (#5162) and dashboard
 * (#5163) build on:
 *   - tool_start → running tool node; tool_result → terminal (done/failed)
 *   - agent_spawned is authoritative for a Task (upgrades the tool node)
 *   - background_work_changed reconciles shell nodes (add / end)
 *   - permission_request / user_question → blocked node; resolved → terminal
 *   - agent_event nests child tools under the parent agent (parentId)
 *   - reset() (turn-end) ends non-shell orphans, shells survive
 *   - clear() (destroy) ends everything and empties the registry
 *   - snapshot-on-subscribe (getSnapshotMessage) is the full current tree
 *   - emitted deltas validate against the @chroxy/protocol wire schemas
 *   - BaseSession wiring: events feed the registry and re-emit activity_*
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  ACTIVITY_SCHEMA_VERSION,
  ServerActivitySnapshotSchema,
  ServerActivityDeltaSchema,
  TURN_TERMINATION_REASONS,
  wasStoppedByUser,
} from '@chroxy/protocol'
import { ActivityRegistry } from '../src/activity-registry.js'
import { BaseSession } from '../src/base-session.js'

// --- registry-in-isolation harness -----------------------------------------

function makeRegistry(sessionId = 's1') {
  const deltas = []
  const r = new ActivityRegistry({
    sessionId,
    emit: (event, payload) => {
      assert.equal(event, 'activity_delta', 'registry only emits activity_delta')
      deltas.push(payload)
    },
  })
  return { r, deltas }
}

function ops(deltas) {
  return deltas.map((d) => d.op)
}

function lastEntry(deltas) {
  return deltas[deltas.length - 1].entry
}

describe('ActivityRegistry — construction', () => {
  it('requires an emit function', () => {
    assert.throws(() => new ActivityRegistry({ sessionId: 's1' }), TypeError)
  })

  it('starts with an empty snapshot', () => {
    const { r } = makeRegistry()
    const snap = r.getSnapshotMessage()
    assert.equal(snap.type, 'activity_snapshot')
    assert.equal(snap.sessionId, 's1')
    assert.equal(snap.schemaVersion, ACTIVITY_SCHEMA_VERSION)
    assert.deepEqual(snap.entries, [])
  })

  it('setSessionId updates the snapshot session id', () => {
    const { r } = makeRegistry('')
    r.setSessionId('sdk-123')
    assert.equal(r.getSnapshotMessage().sessionId, 'sdk-123')
  })
})

describe('ActivityRegistry — tool lifecycle', () => {
  it('tool_start creates a running tool node, tool_result ends it done', () => {
    const { r, deltas } = makeRegistry()
    r.onToolStart({ toolUseId: 't1', tool: 'Bash' })
    assert.deepEqual(ops(deltas), ['started'])
    const started = lastEntry(deltas)
    assert.equal(started.kind, 'tool')
    assert.equal(started.label, 'Bash')
    assert.equal(started.status, 'running')
    assert.equal(started.endedAt, undefined)
    assert.deepEqual(started.outputRef, { kind: 'tool_use', id: 't1' })

    r.onToolResult({ toolUseId: 't1' })
    assert.deepEqual(ops(deltas), ['started', 'ended'])
    const ended = lastEntry(deltas)
    assert.equal(ended.status, 'done')
    assert.ok(ended.endedAt >= ended.startedAt)
    // Terminated nodes drop out of the snapshot.
    assert.equal(r.getEntries().length, 0)
  })

  it('tool_result with isError ends the node as failed', () => {
    const { r, deltas } = makeRegistry()
    r.onToolStart({ toolUseId: 't1', tool: 'Bash' })
    r.onToolResult({ toolUseId: 't1', isError: true })
    assert.equal(lastEntry(deltas).status, 'failed')
  })

  it('tool_result for an unknown id is a no-op', () => {
    const { r, deltas } = makeRegistry()
    r.onToolResult({ toolUseId: 'never-started' })
    assert.equal(deltas.length, 0)
  })

  it('ignores tool_start without a toolUseId', () => {
    const { r, deltas } = makeRegistry()
    r.onToolStart({ tool: 'Bash' })
    r.onToolStart({})
    assert.equal(deltas.length, 0)
  })
})

describe('ActivityRegistry — agent (Task) lifecycle', () => {
  it('agent_spawned creates a running agent node', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'investigate flaky test', startedAt: 1000 })
    const e = lastEntry(deltas)
    assert.equal(e.kind, 'agent')
    assert.equal(e.label, 'investigate flaky test')
    assert.equal(e.status, 'running')
    assert.equal(e.startedAt, 1000)
  })

  it('agent_spawned upgrades a pre-existing tool node in place (Task dedup)', () => {
    const { r, deltas } = makeRegistry()
    // Task fires tool_start AND agent_spawned on the SAME id.
    r.onToolStart({ toolUseId: 'a1', tool: 'Task' })
    r.onAgentSpawned({ toolUseId: 'a1', description: 'do the thing' })
    // One node, upgraded — not two.
    assert.equal(r.getEntries().length, 1)
    const e = r.getEntries()[0]
    assert.equal(e.kind, 'agent')
    assert.equal(e.label, 'do the thing')
    // started then updated (upgrade), no duplicate node.
    assert.deepEqual(ops(deltas), ['started', 'updated'])
  })

  it('tool_start after agent_spawned does not downgrade the agent', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'do the thing' })
    r.onToolStart({ toolUseId: 'a1', tool: 'Task' })
    assert.equal(r.getEntries()[0].kind, 'agent')
    assert.deepEqual(ops(deltas), ['started']) // tool_start was a no-op
  })

  it('agent_completed ends the agent done', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'x' })
    r.onAgentCompleted({ toolUseId: 'a1' })
    assert.equal(lastEntry(deltas).status, 'done')
    assert.equal(r.getEntries().length, 0)
  })

  it('agent tool_result ends the agent (failed on error)', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'x' })
    r.onToolResult({ toolUseId: 'a1', isError: true })
    assert.equal(lastEntry(deltas).status, 'failed')
  })
})

describe('ActivityRegistry — hierarchy via agent_event', () => {
  it('nests child tool_start under the parent agent with parentId', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'parent' })
    r.onAgentEvent({ parentToolUseId: 'a1', type: 'tool_start', payload: { toolUseId: 'c1', tool: 'Read' } })
    const child = lastEntry(deltas)
    assert.equal(child.kind, 'tool')
    assert.equal(child.parentId, 'a1')
    assert.equal(child.label, 'Read')
    assert.equal(child.id, 'a1::c1')
    assert.deepEqual(child.outputRef, { kind: 'tool_use', id: 'c1' })
  })

  it('child tool_result ends the namespaced child node', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'parent' })
    r.onAgentEvent({ parentToolUseId: 'a1', type: 'tool_start', payload: { toolUseId: 'c1', tool: 'Read' } })
    r.onAgentEvent({ parentToolUseId: 'a1', type: 'tool_result', payload: { toolUseId: 'c1' } })
    assert.equal(lastEntry(deltas).status, 'done')
    assert.equal(lastEntry(deltas).id, 'a1::c1')
  })

  it('drops a child whose parent agent is not tracked', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentEvent({ parentToolUseId: 'ghost', type: 'tool_start', payload: { toolUseId: 'c1', tool: 'Read' } })
    assert.equal(deltas.length, 0)
  })

  it('ending the parent agent drains its open children first', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'parent' })
    r.onAgentEvent({ parentToolUseId: 'a1', type: 'tool_start', payload: { toolUseId: 'c1', tool: 'Read' } })
    r.onAgentCompleted({ toolUseId: 'a1' })
    // child ended, then parent ended
    const ended = deltas.filter((d) => d.op === 'ended').map((d) => d.entry.id)
    assert.deepEqual(ended, ['a1::c1', 'a1'])
    assert.equal(r.getEntries().length, 0)
  })

  it('two subagents running the same child tool do not collide', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'a1', description: 'p1' })
    r.onAgentSpawned({ toolUseId: 'a2', description: 'p2' })
    r.onAgentEvent({ parentToolUseId: 'a1', type: 'tool_start', payload: { toolUseId: 'same', tool: 'Read' } })
    r.onAgentEvent({ parentToolUseId: 'a2', type: 'tool_start', payload: { toolUseId: 'same', tool: 'Read' } })
    const ids = r.getEntries().map((e) => e.id).sort()
    assert.deepEqual(ids, ['a1', 'a1::same', 'a2', 'a2::same'])
  })
})

describe('ActivityRegistry — background shells', () => {
  it('reconciles new shells from the pending snapshot', () => {
    const { r, deltas } = makeRegistry()
    r.onBackgroundWorkChanged({ pending: [{ shellId: 'brk1', command: 'npm test', startedAt: 500 }] })
    const e = lastEntry(deltas)
    assert.equal(e.kind, 'shell')
    assert.equal(e.id, 'shell:brk1')
    assert.equal(e.label, 'npm test')
    assert.equal(e.status, 'running')
    assert.equal(e.startedAt, 500)
    assert.deepEqual(e.outputRef, { kind: 'shell', id: 'brk1' })
  })

  it('does not re-emit for a shell already tracked (preserves startedAt)', () => {
    const { r, deltas } = makeRegistry()
    r.onBackgroundWorkChanged({ pending: [{ shellId: 'brk1', command: 'a', startedAt: 500 }] })
    r.onBackgroundWorkChanged({ pending: [{ shellId: 'brk1', command: 'a', startedAt: 999 }] })
    assert.deepEqual(ops(deltas), ['started']) // second snapshot is a no-op for brk1
    assert.equal(r.getEntries()[0].startedAt, 500)
  })

  it('ends a shell that drops out of the pending snapshot', () => {
    const { r, deltas } = makeRegistry()
    r.onBackgroundWorkChanged({ pending: [{ shellId: 'brk1', command: 'a' }] })
    r.onBackgroundWorkChanged({ pending: [] })
    assert.deepEqual(ops(deltas), ['started', 'ended'])
    assert.equal(lastEntry(deltas).kind, 'shell')
    assert.equal(lastEntry(deltas).status, 'done')
  })

  it('handles a missing/non-array pending field as empty', () => {
    const { r, deltas } = makeRegistry()
    r.onBackgroundWorkChanged({})
    r.onBackgroundWorkChanged({ pending: null })
    assert.equal(deltas.length, 0)
  })
})

describe('ActivityRegistry — blocked (permission / question)', () => {
  it('permission_request creates a blocked node, resolved-approve ends it done', () => {
    const { r, deltas } = makeRegistry()
    r.onPermissionRequest({ requestId: 'req1', tool: 'Bash', description: 'rm -rf build' })
    const e = lastEntry(deltas)
    assert.equal(e.status, 'blocked')
    assert.equal(e.label, 'rm -rf build')
    assert.equal(e.id, 'blocked:req1')

    r.onPermissionResolved({ requestId: 'req1', decision: 'allow' })
    assert.equal(lastEntry(deltas).status, 'done')
  })

  it('permission denied / timeout / aborted ends the node failed', () => {
    for (const data of [
      { requestId: 'r', decision: 'deny' },
      { requestId: 'r', reason: 'timeout' },
      { requestId: 'r', reason: 'aborted' },
      { requestId: 'r', reason: 'stopped' }, // #8374: a user Stop is a failed node too
    ]) {
      const { r, deltas } = makeRegistry()
      r.onPermissionRequest({ requestId: 'r', tool: 'Bash' })
      r.onPermissionResolved(data)
      assert.equal(lastEntry(deltas).status, 'failed')
    }
  })

  it('user_question creates a blocked node, resolved via toolUseId ends it', () => {
    const { r, deltas } = makeRegistry()
    r.onUserQuestion({ toolUseId: 'ask-1' })
    assert.equal(lastEntry(deltas).status, 'blocked')
    assert.equal(lastEntry(deltas).id, 'blocked:ask-1')
    r.onPermissionResolved({ toolUseId: 'ask-1', reason: 'aborted' })
    assert.equal(lastEntry(deltas).status, 'failed')
  })

  it('permission_expired ends the blocked node as failed (not done)', () => {
    const { r, deltas } = makeRegistry()
    r.onPermissionRequest({ requestId: 'req1', tool: 'Bash' })
    r.onPermissionExpired({ requestId: 'req1' })
    assert.equal(deltas.at(-1).op, 'ended')
    assert.equal(lastEntry(deltas).status, 'failed')
    assert.equal(r.getEntries().length, 0)
  })
})

describe('ActivityRegistry — reset (turn-end) and clear (destroy)', () => {
  it('reset ends non-shell orphans but leaves shells running', () => {
    const { r, deltas } = makeRegistry()
    r.onToolStart({ toolUseId: 't1', tool: 'Grep' })
    r.onAgentSpawned({ toolUseId: 'a1', description: 'x' })
    r.onBackgroundWorkChanged({ pending: [{ shellId: 'brk1', command: 'a' }] })
    deltas.length = 0
    r.reset()
    // tool + agent ended, shell untouched
    const endedIds = deltas.filter((d) => d.op === 'ended').map((d) => d.entry.id).sort()
    assert.deepEqual(endedIds, ['a1', 't1'])
    const remaining = r.getEntries()
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].kind, 'shell')
    assert.equal(remaining[0].status, 'running')
  })

  // #7340: a confirmed-backgrounded subagent outlives its turn for the same
  // reason a backgrounded shell does. The registry is TOLD which agents those
  // are; it never derives it. Everything else is still an orphan.
  it('reset spares a marked agent and still ends its unmarked siblings', () => {
    const { r, deltas } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'backgrounded' })
    r.onAgentSpawned({ toolUseId: 'fg', description: 'foreground' })
    r.onToolStart({ toolUseId: 't1', tool: 'Grep' })
    r.setAgentOutlivesTurn('bg', true)
    deltas.length = 0
    r.reset()
    const endedIds = deltas.filter((d) => d.op === 'ended').map((d) => d.entry.id).sort()
    assert.deepEqual(endedIds, ['fg', 't1'])
    assert.equal(r.getEntry('bg').status, 'running')
  })

  // The marked agent's own child tool nodes go with it. Ending them would
  // leave a running `Agent` node with every step under it falsely marked done.
  it('reset spares the child tool nodes of a marked agent', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'backgrounded' })
    r.onAgentEvent({ parentToolUseId: 'bg', type: 'tool_start', payload: { toolUseId: 'c1', tool: 'Read' } })
    r.onAgentSpawned({ toolUseId: 'fg', description: 'foreground' })
    r.onAgentEvent({ parentToolUseId: 'fg', type: 'tool_start', payload: { toolUseId: 'c2', tool: 'Read' } })
    r.setAgentOutlivesTurn('bg', true)
    r.reset()
    const ids = r.getEntries().map((e) => e.id).sort()
    assert.equal(ids.length, 2, 'only the marked agent and its child survive')
    assert.ok(ids.some((id) => id === 'bg'))
    assert.ok(ids.some((id) => id.startsWith('bg') && id !== 'bg'), 'the child node survives with its parent')
  })

  // Nothing marked → pre-#7340 behaviour exactly. This is what every
  // provider-death path gets, because `_completeAgents` clears every mark
  // before `reset()` runs.
  it('reset with nothing marked still ends every non-shell entry', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'backgrounded' })
    r.reset()
    assert.equal(r.getEntry('bg'), null)
  })

  // #7340: the mark is cleared by the agent's real terminal signal, so a
  // completed agent stops being exempt from anything.
  it('agent_completed clears the mark, so a later reset does not spare it', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'backgrounded' })
    r.setAgentOutlivesTurn('bg', true)
    r.onAgentCompleted({ toolUseId: 'bg' })
    assert.equal(r.getEntry('bg'), null, 'agent_completed ends the node')
    // ...and the mark did not linger: a fresh node on the same id is sweepable.
    r.onAgentSpawned({ toolUseId: 'bg', description: 'again' })
    r.reset()
    assert.equal(r.getEntry('bg'), null, 'a stale mark would have spared this')
  })

  it('unmarking restores the agent to the sweep (a downward correction)', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'x' })
    r.setAgentOutlivesTurn('bg', true)
    r.setAgentOutlivesTurn('bg', false)
    r.reset()
    assert.equal(r.getEntry('bg'), null)
  })

  it('marking an id the registry has never seen never resurrects it', () => {
    const { r } = makeRegistry()
    r.setAgentOutlivesTurn('ghost', true)
    r.reset()
    assert.equal(r.getEntry('ghost'), null)
    assert.equal(r.getEntries().length, 0)
  })

  // #7340 (review): the one that actually bit. A backgrounded `Agent` returns
  // its tool_result the moment the task STARTS ("task started in background"),
  // so `onToolResult` retired the node within milliseconds of creating it —
  // `cancelActivity` then answered `not-found` for the whole time the subagent
  // ran, and the Control Room tree disagreed with the badge list. The
  // turn-end carve-out alone was inert against this.
  it('a marked agent survives its own tool_result', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'backgrounded' })
    r.setAgentOutlivesTurn('bg', true)
    r.onToolResult({ toolUseId: 'bg', isError: false })
    assert.equal(r.getEntry('bg')?.status, 'running', 'the subagent is still running')
  })

  it('a marked agent keeps its children through its own tool_result', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'backgrounded' })
    r.onAgentEvent({ parentToolUseId: 'bg', type: 'tool_start', payload: { toolUseId: 'c1', tool: 'Read' } })
    r.setAgentOutlivesTurn('bg', true)
    r.onToolResult({ toolUseId: 'bg', isError: false })
    assert.equal(r.getEntries().length, 2, 'parent and child both still running')
  })

  // Negative control: an UNMARKED agent must still be ended by its
  // tool_result, or the carve-out would retire nothing at all.
  it('an unmarked agent is still ended by its tool_result', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'fg', description: 'foreground' })
    r.onToolResult({ toolUseId: 'fg', isError: false })
    assert.equal(r.getEntry('fg'), null)
  })

  it('clear() drops the marks so a marked agent is still terminated', () => {
    const { r } = makeRegistry()
    r.onAgentSpawned({ toolUseId: 'bg', description: 'backgrounded' })
    r.setAgentOutlivesTurn('bg', true)
    r.clear()
    assert.equal(r.getEntries().length, 0)
    // ...and the mark is gone, so a reused registry does not inherit it.
    r.onAgentSpawned({ toolUseId: 'bg', description: 'again' })
    r.reset()
    assert.equal(r.getEntry('bg'), null)
  })

  it('clear ends everything (including shells) and empties the registry', () => {
    const { r, deltas } = makeRegistry()
    r.onToolStart({ toolUseId: 't1', tool: 'Grep' })
    r.onBackgroundWorkChanged({ pending: [{ shellId: 'brk1', command: 'a' }] })
    deltas.length = 0
    r.clear()
    const endedIds = deltas.filter((d) => d.op === 'ended').map((d) => d.entry.id).sort()
    assert.deepEqual(endedIds, ['shell:brk1', 't1'])
    assert.equal(r.getEntries().length, 0)
    // second clear is a no-op
    deltas.length = 0
    r.clear()
    assert.equal(deltas.length, 0)
  })
})

describe('ActivityRegistry — wire-schema compliance', () => {
  it('every emitted delta validates against ServerActivityDeltaSchema', () => {
    const { r, deltas } = makeRegistry('sess-A')
    r.onAgentSpawned({ toolUseId: 'a1', description: 'parent' })
    r.onAgentEvent({ parentToolUseId: 'a1', type: 'tool_start', payload: { toolUseId: 'c1', tool: 'Read' } })
    r.onToolStart({ toolUseId: 't1', tool: 'Bash' })
    r.onBackgroundWorkChanged({ pending: [{ shellId: 'brk1', command: 'npm test' }] })
    r.onPermissionRequest({ requestId: 'req1', tool: 'Bash' })
    r.onToolResult({ toolUseId: 't1', isError: true })
    r.onBackgroundWorkChanged({ pending: [] })
    r.onPermissionResolved({ requestId: 'req1', decision: 'deny' })
    r.onAgentCompleted({ toolUseId: 'a1' })
    assert.ok(deltas.length > 0)
    for (const d of deltas) {
      const parsed = ServerActivityDeltaSchema.safeParse({ type: 'activity_delta', ...d })
      assert.ok(parsed.success, `delta failed schema: ${JSON.stringify(d)} -> ${parsed.error}`)
    }
  })

  it('snapshot validates against ServerActivitySnapshotSchema', () => {
    const { r } = makeRegistry('sess-B')
    r.onToolStart({ toolUseId: 't1', tool: 'Bash' })
    r.onAgentSpawned({ toolUseId: 'a1', description: 'x' })
    const parsed = ServerActivitySnapshotSchema.safeParse(r.getSnapshotMessage())
    assert.ok(parsed.success, `snapshot failed schema: ${parsed.error}`)
    assert.equal(parsed.data.entries.length, 2)
  })
})

// --- BaseSession integration -----------------------------------------------

describe('ActivityRegistry — BaseSession wiring', () => {
  let skillsDir

  beforeEach(() => {
    skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-activity-skills-'))
  })

  // Cleanup in a hook so the temp dir is removed even when an assertion
  // throws mid-test (an inline rmSync would leak the dir on early failure).
  afterEach(() => {
    if (skillsDir) rmSync(skillsDir, { recursive: true, force: true })
  })

  function makeSession() {
    return new BaseSession({ cwd: '/tmp', skillsDir, repoSkillsDir: null })
  }

  it('feeds session events into the registry and re-emits activity_delta', () => {
    const session = makeSession()
    const deltas = []
    session.on('activity_delta', (d) => deltas.push(d))

    session.emit('tool_start', { messageId: 'm1', toolUseId: 't1', tool: 'Bash' })
    session.emit('tool_result', { toolUseId: 't1', result: 'ok', truncated: false })

    assert.deepEqual(ops(deltas), ['started', 'ended'])
    assert.equal(deltas[0].entry.kind, 'tool')
    assert.equal(deltas[1].entry.status, 'done')
  })

  it('getActivitySnapshot reflects in-flight work', () => {
    const session = makeSession()
    session.emit('agent_spawned', { toolUseId: 'a1', description: 'work' })
    const snap = session.getActivitySnapshot()
    assert.equal(snap.type, 'activity_snapshot')
    assert.equal(snap.entries.length, 1)
    assert.equal(snap.entries[0].kind, 'agent')
  })

  it('background_work_changed feeds shell nodes into the registry', () => {
    const session = makeSession()
    const deltas = []
    session.on('activity_delta', (d) => deltas.push(d))
    // Use the real BaseSession path so we exercise the wiring end-to-end.
    session.trackBackgroundShell({ shellId: 'brk1', command: 'npm test' })
    assert.equal(deltas.length, 1)
    assert.equal(deltas[0].entry.kind, 'shell')
    assert.equal(deltas[0].op, 'started')

    session.clearBackgroundShell('brk1')
    assert.equal(deltas.at(-1).op, 'ended')
    assert.equal(deltas.at(-1).entry.kind, 'shell')
  })

  it('_clearMessageState (turn-end) ends non-shell nodes, shells survive', () => {
    const session = makeSession()
    session.emit('tool_start', { messageId: 'm1', toolUseId: 't1', tool: 'Grep' })
    session.trackBackgroundShell({ shellId: 'brk1', command: 'a' })
    const deltas = []
    session.on('activity_delta', (d) => deltas.push(d))

    session._clearMessageState()

    const ended = deltas.filter((d) => d.op === 'ended').map((d) => d.entry.id)
    assert.ok(ended.includes('t1'))
    assert.ok(!ended.includes('shell:brk1'))
    const remaining = session.getActivitySnapshot().entries
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].kind, 'shell')
  })

  it('removeAllListeners (destroy chokepoint) clears the registry', () => {
    const session = makeSession()
    session.trackBackgroundShell({ shellId: 'brk1', command: 'a' })
    const deltas = []
    session.on('activity_delta', (d) => deltas.push(d))

    session.on('result', () => {})
    session.removeAllListeners()

    assert.equal(deltas.length, 1)
    assert.equal(deltas[0].op, 'ended')
    assert.equal(session.getActivitySnapshot().entries.length, 0)
    // The override must still remove ALL session listeners — passing
    // `undefined` to EventEmitter.removeAllListeners is a no-op, so the
    // no-arg forwarding is load-bearing.
    assert.equal(session.listenerCount('result'), 0)
    assert.equal(session.listenerCount('tool_start'), 0)
  })

  it('targeted removeAllListeners(event) does NOT drain the registry', () => {
    const session = makeSession()
    session.trackBackgroundShell({ shellId: 'brk1', command: 'a' })
    session.removeAllListeners('some_other_event')
    assert.equal(session.getActivitySnapshot().entries.length, 1)
  })
})

// --- #9816: the status of a cut-off call follows who ended the turn --------

describe('ActivityRegistry — a call cut off by a turn termination (#9816)', () => {
  // Reasons come from the protocol's own list, plus ones this build does not know:
  // the registry asks the shared predicates, it keeps no list of its own.
  const stopReasons = TURN_TERMINATION_REASONS.filter(wasStoppedByUser)
  const otherReasons = [...TURN_TERMINATION_REASONS.filter((r) => !wasStoppedByUser(r)), 'a_reason_added_by_a_newer_server']

  it('the protocol list has both kinds, so the loops below are not empty', () => {
    assert.ok(stopReasons.length >= 1)
    assert.ok(otherReasons.length >= 2)
  })

  // Both paths: a top-level tool result, and a tool nested under a subagent.
  const paths = {
    'tool result': (r, id, data) => {
      r.onToolStart({ toolUseId: id, tool: 'Bash' })
      r.onToolResult({ toolUseId: id, ...data })
      return id
    },
    'subagent child tool': (r, id, data) => {
      r.onAgentSpawned({ toolUseId: 'agent1', description: 'Review' })
      r.onAgentEvent({ parentToolUseId: 'agent1', type: 'tool_start', payload: { toolUseId: id, tool: 'Bash' } })
      r.onAgentEvent({ parentToolUseId: 'agent1', type: 'tool_result', payload: { toolUseId: id, ...data } })
      return `agent1::${id}`
    },
  }

  for (const [pathName, drive] of Object.entries(paths)) {
    describe(pathName, () => {
      for (const reason of stopReasons) {
        it(`a person's Stop (${reason}) ends done and carries the reason`, () => {
          const { r, deltas } = makeRegistry()
          const id = drive(r, 't1', { isError: true, terminatedReason: reason })
          const ended = deltas.filter((d) => d.op === 'ended').map((d) => d.entry).find((e) => e.id === id)
          assert.equal(ended.status, 'done')
          assert.equal(ended.terminatedReason, reason)
        })
      }

      for (const reason of otherReasons) {
        it(`any other termination (${reason}) ends failed and carries the reason`, () => {
          const { r, deltas } = makeRegistry()
          const id = drive(r, 't1', { isError: true, terminatedReason: reason })
          const ended = deltas.filter((d) => d.op === 'ended').map((d) => d.entry).find((e) => e.id === id)
          assert.equal(ended.status, 'failed')
          assert.equal(ended.terminatedReason, reason)
        })
      }

      it('an error with no reason ends failed with none; an empty reason is no reason', () => {
        for (const data of [{ isError: true }, { isError: true, terminatedReason: '' }]) {
          const { r, deltas } = makeRegistry()
          const id = drive(r, 't1', data)
          const ended = deltas.filter((d) => d.op === 'ended').map((d) => d.entry).find((e) => e.id === id)
          assert.equal(ended.status, 'failed')
          assert.equal(ended.terminatedReason, undefined)
        }
      })

      it('a successful result ends done with no reason', () => {
        const { r, deltas } = makeRegistry()
        const id = drive(r, 't1', {})
        const ended = deltas.filter((d) => d.op === 'ended').map((d) => d.entry).find((e) => e.id === id)
        assert.equal(ended.status, 'done')
        assert.equal(ended.terminatedReason, undefined)
      })
    })
  }

  it('every ended frame validates against the wire schema and keeps status and reason', () => {
    for (const reason of [...stopReasons, ...otherReasons]) {
      const { r, deltas } = makeRegistry()
      r.onToolStart({ toolUseId: 't1', tool: 'Bash' })
      r.onToolResult({ toolUseId: 't1', isError: true, terminatedReason: reason })
      const parsed = ServerActivityDeltaSchema.safeParse({ type: 'activity_delta', ...deltas[deltas.length - 1] })
      assert.equal(parsed.success, true, `the ended delta for ${reason} must validate`)
      assert.equal(parsed.data.entry.terminatedReason, reason)
      assert.equal(parsed.data.entry.status, wasStoppedByUser(reason) ? 'done' : 'failed')
    }
  })
})
