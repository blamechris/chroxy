import { describe, it, expect } from 'vitest'
import type { ChatMessage } from '../types'
import {
  QUESTION_ANSWERED_REASON,
  QUESTION_ANSWERED_ELSEWHERE_FALLBACK,
  markQuestionAnswered,
  answerQuestionInSessions,
  isQuestionAnswerConfirmed,
  markQuestionEnded,
  handlePermissionResolved,
} from './index'
import { REPLAY_RESOLVED_PLACEHOLDER, QUESTION_NOT_DELIVERED_PLACEHOLDER } from '../replay-reconcile'

const q = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1',
  type: 'prompt',
  content: 'Push test?',
  toolUseId: 'ask-1',
  timestamp: 1,
  ...over,
})

describe('handlePermissionResolved reads the answered question variant (#9582)', () => {
  it('parses the reason, the flat answer and the answers map', () => {
    const p = handlePermissionResolved({
      type: 'permission_resolved', toolUseId: 'ask-1', decision: 'answered', reason: 'answered',
      answer: 'Yes', answers: { 'Push test?': 'Yes', 'Which?': ['A', 'B'] },
    })
    expect(p.reason).toBe(QUESTION_ANSWERED_REASON)
    expect(p.toolUseId).toBe('ask-1')
    expect(p.answer).toBe('Yes')
    expect(p.answers).toEqual({ 'Push test?': 'Yes', 'Which?': ['A', 'B'] })
  })
  it('drops malformed answers entries, and an answers map with none left', () => {
    expect(handlePermissionResolved({ type: 'permission_resolved', toolUseId: 'a', answers: { x: 1, y: ['ok', 2] } }).answers).toBeNull()
    expect(handlePermissionResolved({ type: 'permission_resolved', toolUseId: 'a', answers: ['Yes'] }).answers).toBeNull()
    expect(handlePermissionResolved({ type: 'permission_resolved', toolUseId: 'a', answers: { x: 'ok', y: 3 } }).answers).toEqual({ x: 'ok' })
  })
})

describe('markQuestionAnswered (#9582)', () => {
  const yes = { answer: 'Yes', answers: null }

  it('marks a waiting card answered and confirmed', () => {
    const out = markQuestionAnswered([q()], 'ask-1', yes, 42)
    expect(out?.[0]).toMatchObject({ answered: 'Yes', answeredAt: 42, answerConfirmed: true })
  })

  it('replaces the replay sweep placeholder and a not-delivered verdict', () => {
    for (const held of [REPLAY_RESOLVED_PLACEHOLDER, QUESTION_NOT_DELIVERED_PLACEHOLDER]) {
      expect(markQuestionAnswered([q({ answered: held })], 'ask-1', yes, 1)?.[0].answered).toBe('Yes')
    }
  })

  it('keeps answeredAt when the card already holds the same answer (the answering client\'s echo)', () => {
    const out = markQuestionAnswered([q({ answered: 'Yes', answeredAt: 5 })], 'ask-1', yes, 42)
    expect(out?.[0]).toMatchObject({ answered: 'Yes', answeredAt: 5, answerConfirmed: true })
  })

  it('a card already confirmed is not changed again', () => {
    expect(markQuestionAnswered([q({ answered: 'Yes', answerConfirmed: true })], 'ask-1', { answer: 'No', answers: null }, 1)).toBeNull()
  })

  it('matches only a question card with that toolUseId (never a permission prompt)', () => {
    expect(markQuestionAnswered([q({ toolUseId: 'ask-2' })], 'ask-1', yes, 1)).toBeNull()
    expect(markQuestionAnswered([q({ requestId: 'req-1' })], 'ask-1', yes, 1)).toBeNull()
    expect(markQuestionAnswered([q({ type: 'response' })], 'ask-1', yes, 1)).toBeNull()
  })

  it('uses the multi-question summary and keeps the map; drops a stale map for a flat answer', () => {
    const multi = markQuestionAnswered([q()], 'ask-1', { answer: 'x', answers: { 'Q?': ['A', 'B'] } }, 1)
    expect(multi?.[0]).toMatchObject({ answered: 'Q?: A, B', answeredAnswers: { 'Q?': ['A', 'B'] } })
    const flat = markQuestionAnswered([q({ answered: 'old', answeredAnswers: { 'Q?': 'old' } })], 'ask-1', yes, 1)
    expect(flat?.[0].answered).toBe('Yes')
    expect('answeredAnswers' in (flat?.[0] ?? {})).toBe(false)
  })

  it('falls back to a generic label when the frame carries no readable answer', () => {
    expect(markQuestionAnswered([q()], 'ask-1', { answer: null, answers: null }, 1)?.[0].answered).toBe(QUESTION_ANSWERED_ELSEWHERE_FALLBACK)
  })

  it('a confirmed answer survives a later QUESTION_NOT_DELIVERED and a superseded frame', () => {
    const confirmed = markQuestionAnswered([q({ answered: 'No' })], 'ask-1', yes, 1)!
    expect(markQuestionEnded(confirmed, 'ask-1', 'notDelivered')).toBeNull()
    expect(markQuestionEnded(confirmed, 'ask-1', 'superseded')).toBeNull()
  })

  it('answerQuestionInSessions finds the card in any session', () => {
    const hit = answerQuestionInSessions({ a: { messages: [q({ toolUseId: 'x' })] }, b: { messages: [q()] } }, 'ask-1', yes, 1)
    expect(hit?.sessionId).toBe('b')
    expect(hit?.messages[0].answered).toBe('Yes')
    expect(answerQuestionInSessions({ a: { messages: [q({ toolUseId: 'x' })] } }, 'ask-1', yes, 1)).toBeNull()
  })

  it('isQuestionAnswerConfirmed sees only a confirmed question card, in sessions or the flat list', () => {
    expect(isQuestionAnswerConfirmed({ a: { messages: [q({ answered: 'Yes' })] } }, 'ask-1')).toBe(false)
    expect(isQuestionAnswerConfirmed({ a: { messages: [q({ answered: 'Yes', answerConfirmed: true })] } }, 'ask-1')).toBe(true)
    expect(isQuestionAnswerConfirmed({ a: { messages: [q({ answerConfirmed: true })] } }, 'ask-2')).toBe(false)
    expect(isQuestionAnswerConfirmed({}, 'ask-1', [q({ answerConfirmed: true })])).toBe(true)
  })

  it('answerQuestionInSessions stamps the frame\'s own session first', () => {
    const hit = answerQuestionInSessions({ a: { messages: [q()] }, b: { messages: [q()] } }, 'ask-1', yes, 1, 'b')
    expect(hit?.sessionId).toBe('b')
    expect(answerQuestionInSessions({ a: { messages: [q()] } }, 'ask-1', yes, 1, 'gone')?.sessionId).toBe('a')
  })
})
