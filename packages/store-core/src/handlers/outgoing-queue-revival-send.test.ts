import { describe, it, expect } from 'vitest'
import { handleMessageQueued, handleMessageDequeued } from './outgoing-queue'
import type { FakedFreshTurnState } from './outgoing-queue'
import type { ChatMessage, QueuedSessionMessage } from '../types'

/**
 * #10103 — a send to a claude-cli session whose child is not running (after a Stop, or
 * still starting). The client judged the session idle and showed a fresh turn (a
 * 'thinking' bubble, `streamingMessageId: 'pending'`). The server holds the send until
 * the child is up and, because nothing is queued ahead of it, does NOT announce it with
 * `message_queued`: the frames are only the flush. The sequence is the one pinned by
 * packages/server/tests/cli-session-queue-arrival-order.test.js ("a send after a Stop that
 * revives the child is not announced as queued"), replayed through the production handlers.
 */
type State = FakedFreshTurnState & { queuedMessages: QueuedSessionMessage[] }

function replay(frames: Array<Record<string, unknown>>, start: State): State {
  let state = start
  for (const frame of frames) {
    const b = frame.type === 'message_queued' ? handleMessageQueued(frame, 's1') : handleMessageDequeued(frame, 's1')
    if (!b) throw new Error(`malformed frame ${String(frame.type)}`)
    const turnPatch = b.reconcileFakedFreshTurn?.(state) ?? null
    state = { ...state, ...(turnPatch ?? {}), queuedMessages: b.applyTo(state.queuedMessages).queuedMessages }
  }
  return state
}

const optimisticTurn = (): State => ({
  streamingMessageId: 'pending',
  pendingClientMessageId: 'n',
  messages: [
    { id: 'n', type: 'user_input', content: 'N', timestamp: 0 } as ChatMessage,
    { id: 'thinking', type: 'thinking', content: '', timestamp: 0 } as ChatMessage,
  ],
  queuedMessages: [],
})

describe('a send that revives a stopped claude-cli child (#10103)', () => {
  it('the working indicator stays up through the start: only the flush arrives', () => {
    const state = replay([
      { type: 'message_dequeued', clientMessageId: 'n', queueLength: 0, reason: 'flush' },
    ], optimisticTurn())
    expect(state.streamingMessageId).toBe('pending')
    expect(state.messages.some((m) => m.type === 'thinking')).toBe(true)
    expect(state.queuedMessages).toEqual([])
  })

  it('announcing it as queued would have retired the indicator before the child was up', () => {
    const state = replay([
      { type: 'message_queued', clientMessageId: 'n', text: 'N', queueLength: 1 },
      { type: 'message_dequeued', clientMessageId: 'n', queueLength: 0, reason: 'flush' },
    ], optimisticTurn())
    expect(state.streamingMessageId).toBe(null)
    expect(state.messages.some((m) => m.type === 'thinking')).toBe(false)
  })
})
