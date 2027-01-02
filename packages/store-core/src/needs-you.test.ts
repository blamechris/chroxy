import { afterEach, describe, expect, it } from 'vitest'
import type { ActivityEntry } from '@chroxy/protocol'
import { createNeedsYouSelector } from './needs-you'
import { applyActivityDelta, applyActivitySnapshot, clearSessionActivity, createEmptyActivityState } from './activity-state'
import { handleUserQuestion, markQuestionEnded } from './handlers/user-question'
import { noteLivePromptDuringReplay, reconcileReplayStart, resetReplayReconcile } from './replay-reconcile'
import { AWAITING_PERMISSION_GRACE_MS } from './ask-user-question-permission'
import type { ChatMessage } from './types'

const sessions = [{ sessionId: 'a', name: 'Alpha' }, { sessionId: 'b', name: 'Beta' }]
const permission: ChatMessage = { type: 'prompt', id: 'p', requestId: 'req', timestamp: 10, expiresAt: 100, content: 'Example' }
const question = handleUserQuestion({ toolUseId: 'q', questions: [{ question: 'Example?' }], timestamp: 10 }, 'a')!.chatMessage
const inputs = (messages: ChatMessage[]) => ({ sessions, sessionStates: { a: { messages } } })
const activity = (...entries: ActivityEntry[]) => ({
  bySession: { a: { order: entries.map(e => e.id), byId: Object.fromEntries(entries.map(e => [e.id, e])) } },
})
const decision: ActivityEntry = { id: 'decision:session', kind: 'decision', status: 'blocked', label: 'Pick one', startedAt: 10 }

describe('Needs you shortcuts', () => {
  afterEach(() => resetReplayReconcile())

  it('deduplicates requests and sessions, preserving roster order and separate sessions with the same request ID', () => {
    const select = createNeedsYouSelector()
    const state = {
      sessions: [...sessions, ...sessions],
      sessionStates: {
        a: { messages: [permission, permission, question, question], isPlanPending: true },
        b: { messages: [permission] },
      },
      activity: activity(decision, { ...decision, kind: 'tool', id: 'blocked:req' }),
    }
    const first = select(state, 99)
    expect(first.rows.map(r => [r.sessionId, r.reason])).toEqual([
      ['a', 'Permission, Question, Decision'], ['b', 'Permission'],
    ])
    expect(first.nextChangeAt).toBe(100)
    const a = state.sessionStates.a
    expect(select({ ...state, sessionStates: { ...state.sessionStates, a: { ...a, messages: [question, permission] } } }, 99)).toBe(first)
    expect(select(state, 100).rows.map(r => r.reason)).toEqual(['Question, Decision'])
    expect(select({ ...state, sessions: [] }, 100).rows).toEqual([])
  })

  it('retires resolved, stopped and superseded copies, even alongside an older pending card', () => {
    const select = createNeedsYouSelector()
    const ended = markQuestionEnded([question], 'q', 'superseded')!
    expect(select(inputs([permission, { ...permission, permissionOutcome: 'stopped' }, question, ...ended]), 50).rows).toEqual([])
    expect(select(inputs([permission, { ...permission, expiresAt: 49 }, { ...question, toolUseId: 'req' }]), 50).rows[0]?.reason).toBe('Question')
    expect(select({ ...inputs([permission]), resolvedPermissions: { req: 'allow' } }, 50).rows).toEqual([])
    expect(select(inputs([{ ...question, answered: '(resolved)' }, { ...permission, answered: 'deny' }]), 50).rows).toEqual([])
    const done: ActivityEntry = { id: 'blocked:q', kind: 'tool', status: 'done', startedAt: 10, endedAt: 20, label: '' }
    expect(select({ ...inputs([question, permission]), activity: activity(done, { ...done, id: 'blocked:req', status: 'failed' }) }, 50).rows).toEqual([])
  })

  it('binds the end to the held cards in one session, including an immediately pruned snapshot entry', () => {
    const end: ActivityEntry = { id: 'blocked:q', kind: 'tool', status: 'failed', label: '', startedAt: 1, endedAt: 20 }
    const cards = [question, { ...question, id: 'copy' }]
    const activity = applyActivitySnapshot(createEmptyActivityState(), {
      type: 'activity_snapshot', sessionId: 'a', schemaVersion: 1, entries: [end],
    }, 0, cards)
    const state = { sessions, sessionStates: { a: { messages: cards }, b: { messages: [question] } } }
    const select = createNeedsYouSelector()
    expect(activity.bySession.a?.order).toEqual([])
    expect(select({ ...state, activity }).rows.map(r => r.sessionId)).toEqual(['b'])
    expect(select({ ...inputs([...cards, { ...question, id: 'fresh', toolUseId: 'other' }]), activity }).rows[0]?.reason).toBe('Question')
    expect(select({ ...inputs([question]), activity: clearSessionActivity(activity, 'a') }).rows[0]?.reason).toBe('Question')
  })

  it('does not silence another prompt on a reused id, duplicate end or permission/question collision', () => {
    const entry: ActivityEntry = { id: 'blocked:q', kind: 'tool', status: 'done', label: '', startedAt: 1, endedAt: 20 }
    const delta = { type: 'activity_delta', sessionId: 'a', schemaVersion: 1, op: 'ended', entry } as const
    const before = createEmptyActivityState()
    const ended = applyActivityDelta(before, delta, undefined, [question])
    const select = createNeedsYouSelector()
    expect(select({ ...inputs([question]), activity: ended }, 50).rows).toEqual([])
    expect(select({ ...inputs([question]), activity: before }, 50).rows[0]?.reason).toBe('Question')
    const fresh = { ...question, id: 'new' }
    const beforeArrival = applyActivityDelta(before, delta, undefined, [])
    expect(select({ ...inputs([fresh]), activity: beforeArrival }, 50).rows[0]?.reason).toBe('Question')
    const duplicate = applyActivityDelta(ended, delta, undefined, [fresh])
    expect(select({ ...inputs([fresh]), activity: duplicate }, 50).rows[0]?.reason).toBe('Question')
    const cards = [question, { ...permission, requestId: 'q' }]
    const ambiguous = applyActivityDelta(before, delta, undefined, cards)
    expect(select({ ...inputs(cards), activity: ambiguous }, 50).rows[0]?.reason).toBe('Permission, Question')
    expect(select({ ...inputs(cards), activity: ended }, 50).rows[0]?.reason).toBe('Permission')
  })

  it.each([{}, { isPlanPending: true }])('requires independent evidence regardless of the plan flag (%o)', flags => {
    const select = createNeedsYouSelector()
    const ready = { sessions, sessionStates: { a: { messages: [], ...flags } } }
    expect(select(ready).rows).toEqual([])
    expect(select({ ...ready, activity: activity(decision) }).rows[0]?.reason).toBe('Decision')
    const ended = { ...decision, status: 'done' as const, endedAt: 15 }
    expect(select({ ...ready, activity: activity(ended) }).rows).toEqual([])
  })

  it('uses the same question availability as chat and wakes at the grace deadline', () => {
    const select = createNeedsYouSelector()
    const waiting = { ...question, awaitingPermission: true }
    const release = waiting.timestamp + AWAITING_PERMISSION_GRACE_MS
    expect(select(inputs([waiting]), 50)).toEqual({ rows: [], nextChangeAt: release })
    expect(select(inputs([waiting]), release).rows[0]?.reason).toBe('Question')
    const paired = { ...permission, tool: 'AskUserQuestion', permissionToolUseId: 'q' }
    expect(select(inputs([waiting, paired]), 50).rows[0]?.reason).toBe('Permission')
    expect(select(inputs([waiting, { ...paired, answered: 'deny' }]), 50).rows).toEqual([])
    expect(select(inputs([waiting, { ...paired, answered: 'allow' }]), 50).rows[0]?.reason).toBe('Question')
  })

  it.each([true, false])('ignores replay-only questions but keeps live arrivals during replay (full=%s)', full => {
    const select = createNeedsYouSelector()
    reconcileReplayStart('a', full, [])
    expect(select(inputs([question]), 50).rows).toEqual([])
    noteLivePromptDuringReplay('a', question.id)
    expect(select(inputs([question]), 50).rows[0]?.reason).toBe('Question')
  })

  it('only lists selectable sessions and confirmed crashes, with no inference from other activity', () => {
    const select = createNeedsYouSelector()
    const state = {
      sessions: [sessions[0]!, { ...sessions[1]!, starting: true }],
      sessionStates: { a: { health: 'crashed' as const }, b: { isPlanPending: true } },
    }
    expect(select(state).rows.map(r => r.reason)).toEqual(['Crashed'])
    const ordinary = {
      ...inputs([]), sessionNotifications: [{ sessionId: 'a' }], activity: activity(
        { ...decision, label: 'None pending' }, { ...decision, kind: 'tool', id: 'tool' },
        { ...decision, kind: 'agent', id: 'agent', status: 'failed', endedAt: 50 }),
    }
    const empty = select(ordinary)
    expect(empty.rows).toEqual([])
    expect(select(inputs([
      { id: '1', type: 'response', content: 'Done', timestamp: 10 },
      { id: '2', type: 'system', content: 'Stopped', turnOutcome: 'stopped', timestamp: 11 },
      { id: '3', type: 'system', content: 'Interrupted', turnOutcome: 'interrupted', timestamp: 12 },
    ]))).toBe(empty)
  })
})
