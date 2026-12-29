import { describe, it, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '../src/session-manager.js'
import { BaseSession, OUTGOING_QUEUE_MAX, reportInputAdmission } from '../src/base-session.js'
import { registerProvider } from '../src/providers.js'
import { sendOutgoingQueueSnapshot } from '../src/ws-history.js'
import { ServerOutgoingQueueSnapshotSchema } from '@chroxy/protocol'
import { buildContinuationSeed } from '../src/archive-continuation.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

/**
 * #9802 -- a follow-up still queued when the daemon stopped is reported as not sent after
 * the restart. The ids and text of the queued, undispatched follow-ups ride in the session
 * state (`pendingFollowUps`), written when the queue changes (an async write, never per
 * streamed delta). A restore marks each one's history entry not sent, once; the queue itself
 * is NOT persisted or replayed.
 */

/** Every prompt handed to a provider's `sendMessage`, to prove a restore dispatches none. */
const dispatched = []

class FakeQueueSession extends BaseSession {
  static get capabilities() { return {} }
  constructor(opts = {}) { super({ cwd: '/tmp', ...opts }) }
  start() { this._processReady = true }
  interrupt() {}
  destroy() { super.destroy?.() }
  setModel() {}
  setPermissionMode() {}
  sendMessage(prompt, attachments, sendOptions = {}) {
    dispatched.push(prompt)
    if (this._isBusy) {
      this.enqueueOutgoingMessage({ prompt, attachments, sendOptions })
      return
    }
    this._isBusy = true
    reportInputAdmission(sendOptions, { status: 'accepted', delivery: 'dispatch_started' })
  }

  completeTurn() {
    this.emit('result', { cost: 0.01, duration: 5 })
    this._isBusy = false
    this.dequeueNextOutgoing()
  }
}
declareUnknownCustomization(FakeQueueSession)
registerProvider('fake-queue-9802', FakeQueueSession)

class HeldPreflightSession extends FakeQueueSession {
  async sendMessage(prompt, attachments, sendOptions) {
    if (!this._isBusy && this.preflight) {
      this.verifying = true
      await this.preflight.promise
    }
    return super.sendMessage(prompt, attachments, sendOptions)
  }
}
declareUnknownCustomization(HeldPreflightSession)
registerProvider('held-preflight-10160', HeldPreflightSession)

const dir = mkdtempSync(join(tmpdir(), 'chroxy-9802-'))
after(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
const QUEUED = 'zq-distinctive-follow-up-7731'
const tick = () => new Promise((resolve) => process.nextTick(resolve))

describe('a follow-up still queued across a daemon restart (#9802)', () => {
  const managers = []
  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.destroyAll()
      await m._persistence.whenIdle()
    }
  })

  function start(stateFilePath) {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath })
    managers.push(mgr)
    return mgr
  }
  function boot(provider = 'fake-queue-9802') {
    const stateFilePath = join(dir, `state-${++n}.json`)
    const mgr = start(stateFilePath)
    const sid = mgr.createSession({ cwd: '/tmp', provider })
    return { mgr, sid, stateFilePath, session: mgr._sessions.get(sid).session }
  }
  /** What the person types: the daemon records the message, then the provider queues it. */
  function send(ctx, text, id) {
    ctx.mgr.recordUserInput(ctx.sid, text, id)
    ctx.session.sendMessage(text, undefined, { clientMessageId: id })
  }
  /** A graceful restart: the final write, then a NEW manager restores from the file. */
  function restart(ctx) {
    ctx.mgr._flushPersist()
    return restore(ctx)
  }
  function restore(ctx) {
    const mgr = start(ctx.stateFilePath)
    const sid = mgr.restoreState()
    assert.ok(sid, 'restored')
    return { ...ctx, mgr, sid, session: mgr._sessions.get(sid).session }
  }
  const saved = (ctx) => JSON.parse(readFileSync(ctx.stateFilePath, 'utf8')).sessions[0]
  const userEntry = (ctx, id) => ctx.mgr.getHistory(ctx.sid).find((e) => e.type === 'message' && e.messageType === 'user_input' && e.messageId === id)
  const snapshotFrame = (ctx) => {
    const frames = []
    sendOutgoingQueueSnapshot({ sessionManager: ctx.mgr, send: (_ws, m) => frames.push(m) }, {}, ctx.sid)
    return frames[0]
  }
  /** A turn is running and `B` waits behind it. */
  function busyWithB() {
    const ctx = boot()
    send(ctx, 'A', 'm-A')
    send(ctx, 'B', 'm-B')
    return ctx
  }

  it('writes the queued follow-up with the state when it is queued, before any shutdown', async () => {
    const ctx = busyWithB()
    await ctx.mgr._persistence.whenIdle()
    assert.deepEqual(saved(ctx).pendingFollowUps, [{ id: 'm-B', text: 'B' }])
  })

  it('removes it from the written state when it is dispatched', async () => {
    const ctx = busyWithB()
    await ctx.mgr._persistence.whenIdle()
    ctx.session.completeTurn()
    await tick()
    await ctx.mgr._persistence.whenIdle()
    assert.equal('pendingFollowUps' in saved(ctx), false)
  })

  for (const rejects of [false, true]) {
    it(`settles a provider send that ${rejects ? 'rejects' : 'resolves'} without admission (#10160)`, async () => {
      const ctx = busyWithB()
      const admissions = []
      ctx.session._outgoingQueue[0].sendOptions.onInputAdmission = (admission) => admissions.push(admission)
      const end = Promise.withResolvers()
      // Observe the original promise too: the regression must fail on recovery,
      // rather than on an unrelated unhandled-rejection warning.
      end.promise.catch(() => {})
      ctx.session.sendMessage = () => end.promise
      ctx.session.completeTurn()
      await tick()
      if (rejects) end.reject(new Error('preflight failed'))
      else end.resolve()
      await new Promise((resolve) => setImmediate(resolve))
      await ctx.mgr._persistence.whenIdle()
      assert.deepEqual(ctx.session.getQueuedFollowUps(), [])
      assert.equal('pendingFollowUps' in saved(ctx), false)
      assert.equal(userEntry(ctx, 'm-B').notSentReason, 'refused')
      assert.equal(admissions.length, 1)
      assert.equal(admissions[0].status, 'rejected')
      assert.equal(admissions[0].delivery, 'not_dispatched')
    })
  }

  it('dispatch-written retirement is idempotent and independent of admission (#10160)', async () => {
    const ctx = busyWithB()
    const end = Promise.withResolvers()
    const admissions = []
    const settled = []
    let options
    ctx.session._outgoingQueue[0].sendOptions.onInputAdmission = (value) => admissions.push(value)
    ctx.session.on('follow_up_settled', () => settled.push(ctx.session.getQueuedFollowUps()))
    ctx.session.sendMessage = (_prompt, _attachments, sendOptions) => {
      options = sendOptions
      return end.promise
    }
    ctx.session.completeTurn()
    await tick()
    try {
      assert.deepEqual(ctx.session.getQueuedFollowUps(), [{ id: 'm-B', text: 'B' }])
      options.onDispatchWritten?.()
      options.onDispatchWritten?.()
      assert.deepEqual(ctx.session.getQueuedFollowUps(), [], 'writing dispatch retires restart recovery')
      assert.deepEqual(settled, [[]], 'retirement is persisted once')
      assert.deepEqual(admissions, [], 'retirement is not admission')
      reportInputAdmission(options, { status: 'accepted', delivery: 'dispatch_started' })
      assert.equal(admissions.length, 1)
      assert.equal(settled.length, 1)
    } finally {
      end.resolve()
      await tick()
    }
  })

  it('dispatch-written retirement cannot remove a requeued follow-up (#10160)', async () => {
    const ctx = busyWithB()
    const end = Promise.withResolvers()
    let options
    ctx.session.sendMessage = (_prompt, _attachments, sendOptions) => {
      options = sendOptions
      return end.promise
    }
    ctx.session.completeTurn()
    await tick()
    ctx.session._requeueDequeuedFirst({ prompt: 'B', sendOptions: options })
    options.onDispatchWritten?.()
    end.resolve()
    await tick()
    assert.deepEqual(ctx.session.getQueuedFollowUps(), [{ id: 'm-B', text: 'B' }], 'the next flush owns recovery')
    const settled = []
    ctx.session.on('follow_up_settled', () => settled.push(true))
    ctx.session.sendMessage = (_prompt, _attachments, sendOptions) => { options = sendOptions }
    ctx.session.dequeueNextOutgoing()
    await tick()
    options.onDispatchWritten?.()
    options.onDispatchWritten?.()
    assert.deepEqual(ctx.session.getQueuedFollowUps(), [], 'the next dispatch retires its own recovery')
    assert.equal(settled.length, 1)
  })

  it('lists recovery in queue order after a front requeue, with in-flight sends first (#10160)', async () => {
    const ctx = busyWithB()
    const end = Promise.withResolvers()
    ctx.session.sendMessage = () => end.promise
    ctx.session.completeTurn()
    await tick()
    ctx.session.enqueueOutgoingMessage({ prompt: 'C', sendOptions: { clientMessageId: 'm-C' } })
    ctx.session._requeueDequeuedFirst({ prompt: 'D', sendOptions: { clientMessageId: 'm-D' } })
    try {
      assert.deepEqual(ctx.session.getQueuedFollowUps().map(({ id }) => id), ['m-B', 'm-D', 'm-C'])
    } finally {
      ctx.session.clearOutgoingQueue()
      end.resolve()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })

  it('removes it from the written state when it is cancelled', async () => {
    const ctx = busyWithB()
    ctx.session.cancelQueuedMessage('m-B')
    await ctx.mgr._persistence.whenIdle()
    assert.equal('pendingFollowUps' in saved(ctx), false)
  })

  it('reports a follow-up still queued at a graceful stop as not sent, with its text, after the restart', () => {
    const after = restart(busyWithB())
    assert.ok(userEntry(after, 'm-B').notSentReason, 'marked')
    assert.equal(userEntry(after, 'm-B').content, 'B')
    assert.equal(userEntry(after, 'm-A').notSentReason, undefined, 'the running turn is not marked')
    const frame = snapshotFrame(after)
    assert.deepEqual(frame.droppedClientMessageIds, ['m-B'])
    assert.deepEqual(frame.droppedNotSent.map((d) => d.clientMessageId), ['m-B'])
  })

  it('does not replay the queue: nothing is sent or queued after the restore', () => {
    const ctx = busyWithB()
    ctx.mgr._flushPersist()
    dispatched.length = 0
    const after = restore(ctx)
    assert.equal(after.session.outgoingQueueLength, 0)
    assert.deepEqual(dispatched, [], 'the restore handed nothing to a provider')
    assert.equal(after.session.turnActive, false)
  })

  it('does not add a user bubble for a queued daemon wake after restore (#10145)', () => {
    const ctx = boot()
    send(ctx, 'A', 'm-A')
    const wake = 'You have 1 message(s) - run receive_next to read them'
    ctx.session.sendMessage(wake)
    ctx.mgr._flushPersist()
    const [pending] = saved(ctx).pendingFollowUps
    assert.ok(/^srv-[0-9a-f]{32}$/.test(pending.id), 'the idless wake received a server id')
    assert.equal(pending.text, wake)
    assert.equal(userEntry(ctx, pending.id), undefined, 'the wake was never recorded as user input')

    const after = restore(ctx)
    assert.equal(userEntry(after, pending.id), undefined)
    assert.deepEqual(after.mgr.getHistory(after.sid).filter((e) => e.messageType === 'user_input').map((e) => e.content), ['A'])
    assert.equal(after.session.outgoingQueueLength, 0)
    const frame = snapshotFrame(after)
    assert.equal((frame.notSentClientMessageIds ?? []).includes(pending.id), false)
    assert.equal((frame.droppedNotSent ?? []).some((d) => d.clientMessageId === pending.id), false)
  })

  it('keeps a legacy daemon history id classified after restart', () => {
    const ctx = boot()
    send(ctx, 'A', 'm-A')
    // Older histories can hold a user-input entry for a server-assigned wake.
    send(ctx, 'legacy wake', 'srv-existing')
    const after = restart(ctx)
    const frame = snapshotFrame(after)
    assert.deepEqual(frame.daemonClientMessageIds, ['srv-existing'])
    assert.deepEqual(frame.droppedNotSent, [{ clientMessageId: 'srv-existing', reason: 'daemon_restarted', origin: 'daemon', attempt: 2 }])
    assert.equal(after.session.outgoingQueueLength, 0)
  })

  it('reports it once: a second reconnect and a second restore add nothing', () => {
    const first = restart(busyWithB())
    const count = () => first.mgr.getHistory(first.sid).filter((e) => e.messageId === 'm-B').length
    assert.equal(count(), 1)
    assert.deepEqual(snapshotFrame(first).droppedClientMessageIds, ['m-B'])
    assert.deepEqual(snapshotFrame(first).droppedClientMessageIds, ['m-B'], 'a second reconnect names it, not a second report')
    const second = restart(first)
    assert.equal('pendingFollowUps' in saved(second), false, 'consumed by the first restore')
    assert.equal(second.mgr.getHistory(second.sid).filter((e) => e.messageId === 'm-B').length, 1)
    assert.deepEqual(snapshotFrame(second).droppedClientMessageIds, ['m-B'])
  })

  it('never reports a follow-up that ran before the restart', async () => {
    const ctx = busyWithB()
    ctx.session.completeTurn()
    await tick()
    const after = restart(ctx)
    assert.equal(userEntry(after, 'm-B').notSentReason, undefined)
    assert.equal(snapshotFrame(after).droppedClientMessageIds, undefined)
  })

  it('crash after the enqueue write: the follow-up is still reported (nothing is written at exit)', async () => {
    const ctx = busyWithB()
    await ctx.mgr._persistence.whenIdle()
    // The process dies here: no graceful write. The file is what the enqueue wrote.
    const after = restore(ctx)
    assert.ok(userEntry(after, 'm-B').notSentReason)
  })

  it('crash between the dispatch and its write: the stale record reports a follow-up that ran (the one known window)', async () => {
    const ctx = busyWithB()
    await ctx.mgr._persistence.whenIdle()
    const staleCopy = join(dir, `stale-${n}.json`)
    copyFileSync(ctx.stateFilePath, staleCopy)
    ctx.session.completeTurn()
    await tick()
    // The process dies before the dispatch's write lands: the file is the pre-dispatch copy.
    copyFileSync(staleCopy, ctx.stateFilePath)
    ctx.mgr._persistence.cancelPersist()
    const after = restore(ctx)
    assert.ok(userEntry(after, 'm-B').notSentReason, 'reported although it ran')
  })

  it('crash after the dispatch write: it is not reported', async () => {
    const ctx = busyWithB()
    ctx.session.completeTurn()
    await tick()
    await ctx.mgr._persistence.whenIdle()
    const after = restore(ctx)
    assert.equal(userEntry(after, 'm-B').notSentReason, undefined)
  })

  for (const started of [false, true]) {
    it(`crash after the flush write with preflight ${started ? 'released' : 'held'} (#10160)`, async () => {
      const ctx = boot('held-preflight-10160')
      send(ctx, 'A', 'm-A')
      send(ctx, 'B', 'm-B')
      ctx.session.preflight = Promise.withResolvers()
      try {
        ctx.session.completeTurn()
        await tick()
        assert.equal(ctx.session.verifying, true, 'the provider is waiting before dispatch')
        if (started) {
          ctx.session.preflight.resolve()
          await tick()
        }
        await ctx.mgr._persistence.whenIdle()
        // Restore only the completed state write, without a shutdown flush.
        const snapshot = { ...ctx, stateFilePath: join(dir, `preflight-${++n}.json`) }
        copyFileSync(ctx.stateFilePath, snapshot.stateFilePath)
        const after = restore(snapshot)
        assert.equal(userEntry(after, 'm-B').notSentReason, started ? undefined : 'daemon_restarted')
        assert.deepEqual(snapshotFrame(after).droppedClientMessageIds, started ? undefined : ['m-B'])
        assert.equal(after.session.outgoingQueueLength, 0, 'restore never automatically resends')
      } finally {
        ctx.session.preflight.resolve()
        await tick()
      }
    })
  }

  it('recovers a held dispatch and every follow-up in a full queue (#10160)', async () => {
    const ctx = boot('held-preflight-10160')
    send(ctx, 'A', 'm-A')
    send(ctx, 'B', 'm-B')
    ctx.session.preflight = Promise.withResolvers()
    try {
      ctx.session.completeTurn()
      await tick()
      assert.equal(ctx.session.verifying, true)
      // The SDK claims busy while it verifies, so a full queue can form behind it.
      ctx.session._isBusy = true
      const ids = ['m-B']
      for (let i = 0; i < OUTGOING_QUEUE_MAX; i++) {
        const id = `queued-${i}`
        ids.push(id)
        send(ctx, `follow-up ${i}`, id)
      }
      await ctx.mgr._persistence.whenIdle()
      const snapshot = { ...ctx, stateFilePath: join(dir, `full-queue-${++n}.json`) }
      copyFileSync(ctx.stateFilePath, snapshot.stateFilePath)
      const after = restore(snapshot)
      for (const id of ids) assert.equal(userEntry(after, id).notSentReason, 'daemon_restarted', id)
      assert.deepEqual(snapshotFrame(after).droppedClientMessageIds, ids)
    } finally {
      ctx.session.preflight.resolve()
      await tick()
    }
  })

  it('bounds restored recovery to a full dispatch batch plus a full queue (#10160)', () => {
    const ctx = boot()
    const pending = Array.from({ length: OUTGOING_QUEUE_MAX * 2 + 1 }, (_, i) => ({ id: `pending-${i}`, text: `follow-up ${i}` }))
    for (const { id, text } of pending) ctx.mgr.recordUserInput(ctx.sid, text, id)
    ctx.mgr._flushPersist()
    const snapshot = { ...ctx, stateFilePath: join(dir, `bounded-${++n}.json`) }
    const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
    file.sessions[0].pendingFollowUps = pending
    writeFileSync(snapshot.stateFilePath, JSON.stringify(file))
    const after = restore(snapshot)
    for (const { id } of pending.slice(0, -1)) assert.equal(userEntry(after, id).notSentReason, 'daemon_restarted', id)
    assert.equal(userEntry(after, pending.at(-1).id).notSentReason, undefined, 'excess untrusted records are ignored')
  })

  it('keeps the text when the history entry is gone', () => {
    const ctx = busyWithB()
    ctx.mgr._flushPersist()
    const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
    file.sessions[0].history = file.sessions[0].history.filter((e) => e.messageId !== 'm-B')
    writeFileSync(ctx.stateFilePath, JSON.stringify(file))
    const after = restore(ctx)
    assert.equal(userEntry(after, 'm-B').content, 'B')
    assert.ok(userEntry(after, 'm-B').notSentReason)
  })

  it('restores a state file written without the field', () => {
    const ctx = boot()
    send(ctx, 'A', 'm-A')
    ctx.mgr._flushPersist()
    const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
    assert.equal('pendingFollowUps' in file.sessions[0], false)
    const after = restore(ctx)
    assert.equal(userEntry(after, 'm-A').notSentReason, undefined)
  })

  it('restores past a garbled field and reports nothing for it', () => {
    for (const garbled of ['x', 7, {}, [null, 3, 'a', { id: 5, text: 'x' }, { id: '', text: 'x' }, { id: 'm-A' }, { id: 'nope', text: 'x' }]]) {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      file.sessions[0].pendingFollowUps = garbled
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      const after = restore(ctx)
      assert.equal(userEntry(after, 'm-A').notSentReason, undefined, `kept sent for ${JSON.stringify(garbled)}`)
    }
  })

  describe('the reason a restart gives (#10063)', () => {
    it('is daemon_restarted in the history, the replay and the snapshot', () => {
      const after = restart(busyWithB())
      assert.equal(userEntry(after, 'm-B').notSentReason, 'daemon_restarted')
      const frame = snapshotFrame(after)
      assert.deepEqual(frame.droppedNotSent, [{ clientMessageId: 'm-B', reason: 'daemon_restarted', origin: 'user', attempt: 2 }])
      assert.deepEqual(frame.droppedClientMessageIds, ['m-B'], 'the id list still names it, for a client that does not know the reason')
      assert.equal(frame.notSentClientMessageIds, undefined, 'it is not a Stop discard')
      assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success, true)
    })

    it('a trimmed entry re-added from the persisted text carries it too', () => {
      const ctx = busyWithB()
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      file.sessions[0].history = file.sessions[0].history.filter((e) => e.messageId !== 'm-B')
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      assert.equal(userEntry(restore(ctx), 'm-B').notSentReason, 'daemon_restarted')
    })

    it('an old state file with a start_failed entry still restores and is reported as before', () => {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, 'B', 'm-B')
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      const s0 = file.sessions[0]
      delete s0.pendingFollowUps
      s0.history.find((e) => e.messageId === 'm-B').notSentReason = 'start_failed'
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      const after = restore(ctx)
      assert.equal(userEntry(after, 'm-B').notSentReason, 'start_failed', 'kept, not normalised to unknown')
      const frame = snapshotFrame(after)
      assert.deepEqual(frame.droppedNotSent, [{ clientMessageId: 'm-B', reason: 'start_failed', origin: 'user' }])
      assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse(frame).success, true)
    })

    it('a session closed live keeps start_failed (the daemon did not restart)', async () => {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, 'B', 'm-B')
      ctx.mgr.destroySession(ctx.sid)
      await ctx.mgr.whenArchiveIdle()
      const [row] = ctx.mgr.listArchivedSessions().sessions
      const { entries } = await ctx.mgr.getArchivedSessionHistory(row.archiveId)
      assert.equal(entries.find((e) => e.messageId === 'm-B').notSentReason, 'start_failed')
    })

    it('a stale session archived after a restart gets daemon_restarted', async () => {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, 'B', 'm-B')
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      file.sessions[0].lastActivityAt = Date.now() - 25 * 60 * 60 * 1000
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      const mgr = start(ctx.stateFilePath)
      mgr.restoreState()
      const [row] = mgr.listArchivedSessions().sessions
      const { entries } = await mgr.getArchivedSessionHistory(row.archiveId)
      assert.equal(entries.find((e) => e.messageId === 'm-B').notSentReason, 'daemon_restarted')
    })
  })

  describe('a follow-up with no text (#10063)', () => {
    /** A prompt that is not a string (an attachment-only follow-up) waits behind the running turn. */
    function busyWithEmpty() {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      ctx.mgr.recordUserInput(ctx.sid, 'C', 'm-C')
      ctx.session.enqueueOutgoingMessage({ prompt: { not: 'a string' }, sendOptions: { clientMessageId: 'm-C' } })
      return ctx
    }

    it('still marks the history entry when it is held, with no blank text written', () => {
      const ctx = busyWithEmpty()
      ctx.mgr._flushPersist()
      assert.deepEqual(saved(ctx).pendingFollowUps, [{ id: 'm-C', text: '' }])
      const after = restore(ctx)
      assert.equal(userEntry(after, 'm-C').notSentReason, 'daemon_restarted')
      assert.equal(userEntry(after, 'm-C').content, 'C')
    })

    it('does not re-add a blank "Not sent" bubble when the entry was trimmed', () => {
      const ctx = busyWithEmpty()
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      file.sessions[0].history = file.sessions[0].history.filter((e) => e.messageId !== 'm-C')
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      const after = restore(ctx)
      assert.equal(userEntry(after, 'm-C'), undefined, 'nothing to show, nothing re-added')
      assert.equal(snapshotFrame(after)?.droppedClientMessageIds, undefined)
    })

    it('does not re-add one to a stale session archived without a restore', async () => {
      const ctx = busyWithEmpty()
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      file.sessions[0].history = file.sessions[0].history.filter((e) => e.messageId !== 'm-C')
      file.sessions[0].lastActivityAt = Date.now() - 25 * 60 * 60 * 1000
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      const mgr = start(ctx.stateFilePath)
      mgr.restoreState()
      const [row] = mgr.listArchivedSessions().sessions
      const { entries } = await mgr.getArchivedSessionHistory(row.archiveId)
      assert.equal(entries.find((e) => e.messageId === 'm-C'), undefined)
    })
  })

  describe('a follow-up over the text cap (#10063)', () => {
    const MARKER = '[... message truncated]'
    const long = 'x'.repeat(6000)

    it('is written within the cap and ends with a visible marker', () => {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, long, 'm-B')
      ctx.mgr._flushPersist()
      const [{ text }] = saved(ctx).pendingFollowUps
      assert.equal(text.length, 4000)
      assert.ok(text.endsWith(MARKER))
    })

    it('shows the marker on a re-added entry', () => {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, long, 'm-B')
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      file.sessions[0].history = file.sessions[0].history.filter((e) => e.messageId !== 'm-B')
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      const content = userEntry(restore(ctx), 'm-B').content
      assert.ok(content.endsWith(MARKER))
      assert.equal(content.length, 4000)
    })

    it('adds no marker to a text at the cap, and bounding twice adds none', () => {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, 'y'.repeat(4000), 'm-B')
      ctx.mgr._flushPersist()
      assert.equal(saved(ctx).pendingFollowUps[0].text, 'y'.repeat(4000))
      const ctx2 = boot()
      send(ctx2, 'A', 'm-A')
      send(ctx2, long, 'm-B')
      ctx2.mgr._flushPersist()
      const once = saved(ctx2).pendingFollowUps[0].text
      restart(ctx2)
      assert.equal(once.split(MARKER).length, 2, 'one marker')
    })
  })

  describe('a follow-up shifted off the queue for dispatch (#10063)', () => {
    it('is still listed in that tick (the send may never run), and gone once the send ran', async () => {
      const ctx = busyWithB()
      ctx.session.completeTurn() // shifts B; the deferred send runs on the next tick
      assert.deepEqual(ctx.session.getQueuedFollowUps(), [{ id: 'm-B', text: 'B' }])
      await tick()
      assert.deepEqual(ctx.session.getQueuedFollowUps(), [])
    })

    it('a close in that tick, with teardown setting _destroying, archives it as not sent and sends nothing', async () => {
      const ctx = busyWithB()
      ctx.session.completeTurn()
      dispatched.length = 0
      ctx.session._destroying = true // what a real provider's destroy() does
      ctx.mgr.destroySession(ctx.sid)
      await ctx.mgr.whenArchiveIdle()
      await tick()
      assert.deepEqual(dispatched, [], 'the provider received no send')
      const [row] = ctx.mgr.listArchivedSessions().sessions
      const { entries } = await ctx.mgr.getArchivedSessionHistory(row.archiveId)
      assert.equal(entries.find((e) => e.messageId === 'm-B').notSentReason, 'start_failed')
    })

    it('a record written in that tick is replaced by the persist the send triggers', async () => {
      const ctx = busyWithB()
      ctx.mgr._flushPersist()
      ctx.session.completeTurn()
      ctx.mgr._flushPersist()
      assert.deepEqual(saved(ctx).pendingFollowUps, [{ id: 'm-B', text: 'B' }], 'listed while in flight')
      await tick()
      await ctx.mgr._persistence.whenIdle()
      assert.equal('pendingFollowUps' in saved(ctx), false)
    })
  })

  describe('a session archived without being restored (stale past the inactivity TTL)', () => {
    /** The state file a daemon left behind, then a boot a day later. */
    async function bootStale({ trimEntry = false, text = 'B' } = {}) {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, text, 'm-B')
      ctx.mgr._flushPersist()
      const file = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8'))
      const s0 = file.sessions[0]
      assert.deepEqual(s0.pendingFollowUps, [{ id: 'm-B', text }])
      if (trimEntry) s0.history = s0.history.filter((e) => e.messageId !== 'm-B')
      s0.lastActivityAt = Date.now() - 25 * 60 * 60 * 1000
      writeFileSync(ctx.stateFilePath, JSON.stringify(file))
      const mgr = start(ctx.stateFilePath)
      mgr.restoreState()
      assert.equal(mgr.listSessions().length, 0, 'control: stale, not restored')
      const [row] = mgr.listArchivedSessions().sessions
      assert.ok(row, 'archived')
      return (await mgr.getArchivedSessionHistory(row.archiveId)).entries
    }
    const bubble = (entries, id) => entries.find((e) => e.messageType === 'user_input' && e.messageId === id)

    it('the archive marks the follow-up not sent, and a continuation seed leaves its text out', async () => {
      const entries = await bootStale()
      assert.ok(bubble(entries, 'm-B').notSentReason, 'marked in the archive')
      assert.equal(bubble(entries, 'm-A').notSentReason, undefined)
      assert.equal(JSON.stringify(buildContinuationSeed(entries)).includes('"B"'), false)
      assert.equal(JSON.stringify(buildContinuationSeed(entries)).includes('A'), true, 'control: sent text is seeded')
    })

    it('the continuation seed omits a distinctive queued text and counts only the sent message', async () => {
      const entries = await bootStale({ text: QUEUED })
      const seed = buildContinuationSeed(entries)
      assert.equal(seed.text.includes(QUEUED), false)
      assert.equal(seed.text.includes('User: A'), true, 'control: sent text is seeded')
      assert.equal(seed.messagesIncluded, 1)
    })

    it('a trimmed entry is re-added from the persisted text and marked', async () => {
      const entries = await bootStale({ trimEntry: true })
      assert.equal(bubble(entries, 'm-B').content, 'B')
      assert.ok(bubble(entries, 'm-B').notSentReason)
    })
  })

  describe('a session closed live with a follow-up still queued', () => {
    it('archives it as not sent and keeps its text out of the continuation seed', async () => {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, QUEUED, 'm-B')
      ctx.mgr.destroySession(ctx.sid)
      await ctx.mgr.whenArchiveIdle()
      const [row] = ctx.mgr.listArchivedSessions().sessions
      assert.ok(row, 'archived')
      const { entries } = await ctx.mgr.getArchivedSessionHistory(row.archiveId)
      const b = entries.find((e) => e.messageType === 'user_input' && e.messageId === 'm-B')
      assert.ok(b?.notSentReason, 'marked not sent in the archive')
      const seed = buildContinuationSeed(entries)
      assert.equal(seed.text.includes(QUEUED), false)
      assert.equal(seed.messagesIncluded, 1)
    })
  })

  describe('a parked failed restore with a follow-up still queued', () => {
    function parked({ trimEntry = false } = {}) {
      const ctx = boot()
      send(ctx, 'A', 'm-A')
      send(ctx, QUEUED, 'm-B')
      ctx.mgr._flushPersist()
      const payload = JSON.parse(readFileSync(ctx.stateFilePath, 'utf8')).sessions[0]
      if (trimEntry) payload.history = payload.history.filter((e) => e.messageId !== 'm-B')
      const mgr = start(join(dir, `state-${++n}.json`))
      mgr._registerFailedRestore({ ...payload, id: 'parked-1' }, Object.assign(new Error('cwd gone'), { code: 'CWD_MISSING' }))
      return mgr
    }
    const b = (mgr) => mgr.getFailedRestoreHistory('parked-1').entries.find((e) => e.messageId === 'm-B')

    it('shows it as not sent in the history view and keeps the parked payload for retry', () => {
      const mgr = parked()
      assert.ok(b(mgr)?.notSentReason)
      assert.deepEqual(mgr._failedRestores.get('parked-1').saved.pendingFollowUps, [{ id: 'm-B', text: QUEUED }])
    })

    it('re-adds missing client input but not a missing daemon wake in failed-restore history', () => {
      const mgr = parked({ trimEntry: true })
      const payload = mgr._failedRestores.get('parked-1').saved
      payload.pendingFollowUps.push({ id: 'srv-wake', text: 'internal wake' })
      payload.pendingFollowUps.push({ id: 'srv-existing', text: 'existing input' })
      payload.history.push({ type: 'message', messageType: 'user_input', messageId: 'srv-existing', content: 'existing input' })
      const entries = mgr.getFailedRestoreHistory('parked-1').entries
      assert.equal(entries.some((e) => e.messageId === 'srv-wake'), false)
      assert.equal(entries.find((e) => e.messageId === 'm-B')?.content, QUEUED)
      assert.equal(entries.find((e) => e.messageId === 'm-B')?.notSentReason, 'daemon_restarted')
      assert.equal(entries.find((e) => e.messageId === 'srv-existing')?.notSentReason, 'daemon_restarted')
    })

    it('shows a trimmed one from the persisted text', () => {
      const mgr = parked({ trimEntry: true })
      assert.equal(b(mgr)?.content, QUEUED)
      assert.ok(b(mgr)?.notSentReason)
    })
  })
})
