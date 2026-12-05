/**
 * #9541 -- the notes around a taken-over conversation's earlier turns: read off the
 * frame's `subtype`, kept in the chat flow, kept off the System tab.
 */
import { describe, it, expect } from 'vitest'
import { handleMessage } from './handlers/stream'
import { buildChatViewMessages } from './buildChatViewMessages'
import { isEarlierHistoryNote } from './earlier-history-note'
import { isSystemTabMessage } from './turn-outcome-marker'
import type { ChatMessage } from './types'

const wire = (extra: Record<string, unknown>) => handleMessage(
  { messageType: 'system', content: 'Taken over in Chroxy. New turns follow.', timestamp: 5, ...extra },
  'sess-active', false, [],
)

describe('earlier-history notes (#9541)', () => {
  it('a system frame with subtype earlier_history becomes a marked system message', () => {
    const out = wire({ subtype: 'earlier_history' })
    expect(out.shouldDispatch).toBe(true)
    if (out.shouldDispatch) {
      expect(out.chatMessage.type).toBe('system')
      expect(out.chatMessage.earlierHistory).toBe(true)
      expect(isEarlierHistoryNote(out.chatMessage)).toBe(true)
    }
  })

  it('control: a bare system frame, or the subtype on a non-system frame, is not a note', () => {
    const bare = wire({})
    const wrongType = handleMessage({ messageType: 'response', subtype: 'earlier_history', content: 'x', timestamp: 1 }, 'sess-active', false, [])
    for (const out of [bare, wrongType]) {
      expect(out.shouldDispatch).toBe(true)
      if (out.shouldDispatch) expect(out.chatMessage.earlierHistory).toBeUndefined()
    }
  })

  it('the chat pipeline keeps the notes (and only them) and the System tab leaves them out', () => {
    const note = { id: 'n1', type: 'system', content: 'lead', timestamp: 1, earlierHistory: true } as ChatMessage
    const bare = { id: 'n2', type: 'system', content: 'plain', timestamp: 2 } as ChatMessage
    const user = { id: 'u1', type: 'user_input', content: 'q', timestamp: 3 } as ChatMessage
    const tail = { id: 'n3', type: 'system', content: 'trail', timestamp: 4, earlierHistory: true } as ChatMessage
    const out = buildChatViewMessages([note, bare, user, tail], null)
    expect(out.chatMessages.map((m) => m.id)).toEqual(['n1', 'u1', 'n3'])
    expect(out.chatTailMessageId, 'a trailing note is not the conversation tail').toBe('u1')
    expect([note, bare, user, tail].filter(isSystemTabMessage).map((m) => m.id)).toEqual(['n2'])
  })
})
