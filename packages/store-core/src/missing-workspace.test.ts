import { describe, it, expect } from 'vitest'
import { handleMessage } from './handlers/stream'
import { buildChatViewMessages } from './buildChatViewMessages'
import { isSystemTabMessage } from './turn-outcome-marker'
import type { ChatMessage } from './types'

const content = "This session's workspace is missing. Changes saved only there may be lost. Check your commits and backups before continuing."
const frame = { messageType: 'system', subtype: 'missing_workspace', content, timestamp: 10 }
const bare: ChatMessage = { id: 'bare', type: 'system', content, timestamp: 10 }

describe('missing-workspace warning (#9791)', () => {
  it.each([false, true])('stays in chat and off the System badge, replay=%s', (replay) => {
    const out = handleMessage({ ...frame, ...(replay ? { historySeq: 2 } : {}) }, 's', replay, [])
    expect(out.shouldDispatch).toBe(true)
    if (!out.shouldDispatch) throw new Error('warning was dropped')
    const reply: ChatMessage = { id: 'reply', type: 'response', content: 'answer', timestamp: 5 }
    const messages = [reply, out.chatMessage]
    expect(buildChatViewMessages(messages, null).chatMessages.map((m) => m.content)).toEqual(['answer', content])
    expect(buildChatViewMessages(messages, null).chatTailMessageId).toBe('reply')
    expect(messages.filter(isSystemTabMessage)).toEqual([])
  })

  it('an unmarked structural lookalike cannot suppress the replayed warning', () => {
    const out = handleMessage({ ...frame, historySeq: 2 }, 's', true, [bare])
    expect(out.shouldDispatch).toBe(true)
    if (!out.shouldDispatch) throw new Error('lookalike hid the warning')
    expect(handleMessage({ ...frame, historySeq: 2 }, 's', true, [out.chatMessage]).shouldDispatch).toBe(false)
    expect(handleMessage({ ...frame, subtype: undefined, historySeq: 3 }, 's', true, [out.chatMessage]).shouldDispatch).toBe(true)
  })

  it('keeps repeated incidents distinct even with identical timestamps and words', () => {
    const first = handleMessage({ ...frame, messageId: 'incident-1' }, 's', false, [])
    if (!first.shouldDispatch) throw new Error('first warning dropped')
    const second = handleMessage({ ...frame, messageId: 'incident-2', historySeq: 3 }, 's', true, [first.chatMessage])
    expect(second.shouldDispatch).toBe(true)
    if (!second.shouldDispatch) throw new Error('second warning dropped')
    expect(handleMessage({ ...frame, messageId: 'incident-2', historySeq: 3 }, 's', true, [first.chatMessage, second.chatMessage]).shouldDispatch).toBe(false)
  })

  it('older daemon notices and markers on non-system frames keep their existing routing', () => {
    expect(isSystemTabMessage(bare)).toBe(true)
    expect(buildChatViewMessages([bare], null).chatMessages).toEqual([])
    const out = handleMessage({ ...frame, messageType: 'response' }, 's', false, [])
    expect(out.shouldDispatch).toBe(true)
    if (out.shouldDispatch) expect(out.chatMessage).not.toHaveProperty('missingWorkspace')
  })
})
