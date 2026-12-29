/**
 * Tests for the shared ChatView message pipeline (#4806).
 *
 * Pipeline shape under test:
 *   storeMessages -> filter(system) -> groupMessages -> applyStreamingOverlay
 *     -> { chatMessages, displayGroups, chatToolGroupPayloads, chatTailMessageId,
 *          storeMsgMap, stalledPromptIds }
 *
 * This is the platform-agnostic core that both the dashboard's
 * `useChatMessages` hook and the mobile `ChatView` consume. Same coverage
 * the dashboard hook test had, run directly against the pure function.
 */
import { describe, it, expect } from 'vitest'
import {
  buildChatViewMessages,
  toChatViewMessage,
  isHiddenInCompactMode,
  formatThinkingDuration,
  formatThinkingFooter,
  lastThinkingLines,
  THINKING_WINDOW_LINES,
} from './buildChatViewMessages'
import type { ChatMessage } from './types'

function msg(partial: Partial<ChatMessage> & { id: string; type: ChatMessage['type'] }): ChatMessage {
  return {
    content: '',
    timestamp: 0,
    ...partial,
  } as ChatMessage
}

describe('buildChatViewMessages', () => {
  describe('contentless assistant response (#8271)', () => {
    const user = msg({ id: 'u1', type: 'user_input', content: 'hi', timestamp: 1 })
    const err = msg({ id: 'e1', type: 'error', content: 'No response for 90 seconds', code: 'stream_stall', timestamp: 3 })

    it('drops an empty response row once the turn is over (stall / AUTH_REQUIRED)', () => {
      const empty = msg({ id: 'r1', type: 'response', content: '', timestamp: 2 })
      const out = buildChatViewMessages([user, empty, err], null)
      expect(out.chatMessages.map(m => m.id)).toEqual(['u1', 'e1'])
      expect(out.displayGroups.length).toBe(2)
      expect(out.chatTailMessageId).toBe('e1')
    })

    it('drops a whitespace-only response row once the turn is over', () => {
      const blank = msg({ id: 'r1', type: 'response', content: ' \n ', timestamp: 2 })
      const out = buildChatViewMessages([user, blank, err], null)
      expect(out.chatMessages.map(m => m.id)).toEqual(['u1', 'e1'])
    })

    it('keeps the empty slot while it is the live streaming target', () => {
      const empty = msg({ id: 'r1', type: 'response', content: '', timestamp: 2 })
      const out = buildChatViewMessages([user, empty], 'r1')
      expect(out.chatMessages.map(m => m.id)).toEqual(['u1', 'r1'])
    })

    it('keeps a response that has text', () => {
      const text = msg({ id: 'r1', type: 'response', content: 'hello', timestamp: 2 })
      const out = buildChatViewMessages([user, text, err], null)
      expect(out.chatMessages.map(m => m.id)).toEqual(['u1', 'r1', 'e1'])
    })

    it('keeps tool and thinking rows of a turn whose response is empty', () => {
      const thinking = msg({ id: 'th1', type: 'thinking', content: 'hmm', timestamp: 2 })
      const empty = msg({ id: 'r1', type: 'response', content: '', timestamp: 2 })
      const tool = msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash', timestamp: 3 } as Partial<ChatMessage> & { id: string; type: ChatMessage['type'] })
      const out = buildChatViewMessages([user, thinking, empty, tool], null)
      expect(out.chatMessages.map(m => m.id)).toEqual(['u1', 'th1', 't1'])
    })
  })

  it('projects the authoritative replay tail once per id without changing reconciliation storage (#8240)', () => {
    const cached = msg({ id: 'input-1', type: 'user_input', content: 'optimistic', timestamp: 1 })
    const authoritative = msg({ id: 'input-1', type: 'user_input', content: 'recorded', timestamp: 3 })
    const reply = msg({ id: 'reply-1', type: 'response', content: 'done', timestamp: 4 })
    const messages = [cached, msg({ id: 'other', type: 'user_input', content: 'recorded', timestamp: 2 }), authoritative, reply]
    const snapshot = [...messages]
    const out = buildChatViewMessages(messages, null)
    expect(out.chatMessages.map(m => m.id)).toEqual(['other', 'input-1', 'reply-1'])
    expect(out.chatMessages.find(m => m.id === 'input-1')?.content).toBe('recorded')
    expect(out.storeMsgMap.get('input-1')).toBe(authoritative)
    expect([...out.storeMsgMap.keys()]).toEqual(['other', 'input-1', 'reply-1'])
    expect(out.displayGroups.flatMap(g => g.type === 'single' ? [g.message.id] : g.messages.map(m => m.id))).toEqual(['other', 'input-1', 'reply-1'])
    expect(out.chatTailMessageId).toBe('reply-1')
    expect(messages).toEqual(snapshot)
    expect(messages[0]).toBe(cached)
  })

  it('deduplicates before tool grouping and prompt suppression so derived views agree (#8240)', () => {
    const freshPrompt = msg({ id: 'prompt-1', type: 'prompt', content: 'new question' })
    const firstTool = msg({ id: 'tool-1', type: 'tool_use', content: 'old' })
    const latestTool = msg({ id: 'tool-1', type: 'tool_use', content: 'new' })
    const messages = [
      firstTool,
      msg({ id: 'prompt-1', type: 'prompt', content: 'old question' }),
      msg({ id: 'error-1', type: 'error', code: 'ASK_USER_QUESTION_STALL', content: 'expired' }),
      freshPrompt,
      latestTool,
      msg({ id: 'tool-2', type: 'tool_use', content: 'second tool' }),
    ]
    const out = buildChatViewMessages(messages, null)
    expect(out.stalledPromptIds.has('prompt-1')).toBe(false)
    expect(out.storeMsgMap.get('prompt-1')).toBe(freshPrompt)
    const payload = [...out.chatToolGroupPayloads.values()][0]!
    expect(payload.messages.map(m => m.id)).toEqual(['tool-1', 'tool-2'])
    expect(payload.messages[0]).toBe(latestTool)
    expect(new Set(out.chatMessages.map(m => m.id)).size).toBe(out.chatMessages.length)
  })

  it('returns empty derivations for empty input', () => {
    const out = buildChatViewMessages([], null)
    expect(out.chatMessages).toEqual([])
    expect(out.displayGroups).toEqual([])
    expect(out.chatToolGroupPayloads.size).toBe(0)
    expect(out.chatTailMessageId).toBeNull()
    expect(out.storeMsgMap.size).toBe(0)
    expect(out.stalledPromptIds.size).toBe(0)
  })

  it('filters out `system` events (they belong on the System tab)', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'hi' }),
      msg({ id: 's1', type: 'system', content: 'connected' }),
      msg({ id: 'r1', type: 'response', content: 'hello' }),
    ]
    const out = buildChatViewMessages(messages, null)
    const ids = out.chatMessages.map(m => m.id)
    expect(ids).toEqual(['u1', 'r1'])
    // displayGroups also reflects the filtered list (system row excluded).
    const groupIds = out.displayGroups.flatMap(g =>
      g.type === 'single' ? [g.message.id] : g.messages.map(m => m.id),
    )
    expect(groupIds).toEqual(['u1', 'r1'])
  })

  // #7201 — the system filter must stay UNCONDITIONAL, including for messages
  // carrying compactMetadata.
  //
  // Mobile reinserts compaction markers inline via ChatView's
  // insertCompactionMarkers, because a compaction boundary is positional. The
  // dashboard runs this same pipeline across both its Chat and System tabs. If
  // this filter ever gained a compactMetadata exemption — e.g.
  // `if (m.type === 'system' && m.compactMetadata == null) return false` — the
  // marker would reach chatMessages/displayGroups directly AND be reinserted,
  // double-rendering on the dashboard.
  //
  // The pre-existing system-filter test above uses a fixture with no
  // compactMetadata, so it cannot catch that regression. This one can.
  it('filters out `system` events even when they carry compactMetadata (#7201)', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'hi' }),
      msg({
        id: 'compact1',
        type: 'system',
        content: 'Context compacted (auto): 128,000 → 12,000 tokens',
        compactMetadata: { trigger: 'auto', preTokens: 128_000, postTokens: 12_000, durationMs: 2_500 },
      }),
      msg({ id: 'r1', type: 'response', content: 'hello' }),
    ]
    const out = buildChatViewMessages(messages, null)

    expect(out.chatMessages.map(m => m.id)).toEqual(['u1', 'r1'])
    const groupIds = out.displayGroups.flatMap(g =>
      g.type === 'single' ? [g.message.id] : g.messages.map(m => m.id),
    )
    expect(groupIds).toEqual(['u1', 'r1'])
    // Explicit: the marker must not appear by ANY route through this pipeline.
    expect(groupIds).not.toContain('compact1')
  })

  it('passes singleton tool_use through as `tool_use`, not collapsed', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'do a thing' }),
      msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
      msg({ id: 'r1', type: 'response', content: 'done' }),
    ]
    const out = buildChatViewMessages(messages, null)
    const types = out.chatMessages.map(m => m.type)
    expect(types).toEqual(['user_input', 'tool_use', 'response'])
    expect(out.chatToolGroupPayloads.size).toBe(0)
  })

  it('collapses a run of 2+ tool_use into a tool_group; thinking stays standalone (#6756)', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'do many things' }),
      msg({ id: 'th1', type: 'thinking', content: 'planning' }),
      msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
      msg({ id: 't2', type: 'tool_use', content: '', tool: 'Read' }),
      msg({ id: 'r1', type: 'response', content: 'done' }),
    ]
    const out = buildChatViewMessages(messages, null)
    const types = out.chatMessages.map(m => m.type)
    // #6756 — the thinking bubble renders as its own row (reaching ThinkingBody),
    // and only the two contiguous tool_use bubbles collapse into a tool_group.
    expect(types).toEqual(['user_input', 'thinking', 'tool_group', 'response'])

    const groupRow = out.chatMessages.find(m => m.type === 'tool_group')!
    expect(groupRow.id).toBe('activity-t1')

    const payload = out.chatToolGroupPayloads.get('activity-t1')
    expect(payload).toBeDefined()
    expect(payload!.messages.map(m => m.id)).toEqual(['t1', 't2'])
    expect(payload!.isActive).toBe(false)
  })

  it('sets chatTailMessageId to the last entry id', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'a' }),
      msg({ id: 'r1', type: 'response', content: 'b' }),
    ]
    const out = buildChatViewMessages(messages, null)
    expect(out.chatTailMessageId).toBe('r1')
  })

  it('chatTailMessageId reflects synthetic group id when tail is a tool_group', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'go' }),
      msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
      msg({ id: 't2', type: 'tool_use', content: '', tool: 'Bash' }),
    ]
    const out = buildChatViewMessages(messages, null)
    expect(out.chatTailMessageId).toBe('activity-t1')
  })

  it('marks the trailing activity group active when streamingMessageId matches last msg', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'go' }),
      msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
      msg({ id: 't2', type: 'tool_use', content: '', tool: 'Bash' }),
    ]
    const out = buildChatViewMessages(messages, 't2')
    const payload = out.chatToolGroupPayloads.get('activity-t1')
    expect(payload?.isActive).toBe(true)

    // displayGroups overlay also reflects active state on the trailing group.
    const lastGroup = out.displayGroups[out.displayGroups.length - 1]
    expect(lastGroup.type).toBe('activity')
    if (lastGroup.type === 'activity') {
      expect(lastGroup.isActive).toBe(true)
    }
  })

  it('does not include singleton activity groups in the payload map', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'go' }),
      msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
      msg({ id: 'r1', type: 'response', content: 'done' }),
      msg({ id: 't2', type: 'tool_use', content: '', tool: 'Read' }),
    ]
    const out = buildChatViewMessages(messages, null)
    expect(out.chatToolGroupPayloads.size).toBe(0)
  })

  it('storeMsgMap keys by message id and preserves the original ChatMessage shape', () => {
    const messages = [
      msg({ id: 'u1', type: 'user_input', content: 'hi' }),
      msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
    ]
    const out = buildChatViewMessages(messages, null)
    expect(out.storeMsgMap.size).toBe(2)
    expect(out.storeMsgMap.get('t1')?.tool).toBe('Bash')
    // Map values are the original ChatMessage references, not copies.
    expect(out.storeMsgMap.get('u1')).toBe(messages[0])
  })

  it('storeMsgMap includes system events too (renderMessage may inspect them)', () => {
    const messages = [
      msg({ id: 's1', type: 'system', content: 'connected' }),
      msg({ id: 'r1', type: 'response', content: 'hi' }),
    ]
    const out = buildChatViewMessages(messages, null)
    expect(out.storeMsgMap.get('s1')).toBeDefined()
  })

  describe('stalledPromptIds (#4615)', () => {
    it('is empty when no ASK_USER_QUESTION_STALL error is present', () => {
      const messages = [
        msg({ id: 'p1', type: 'prompt', content: 'pick one' }),
      ]
      const out = buildChatViewMessages(messages, null)
      expect(out.stalledPromptIds.size).toBe(0)
    })

    it('marks all unanswered prompts BEFORE the stall error as stalled', () => {
      const messages: ChatMessage[] = [
        msg({ id: 'p1', type: 'prompt', content: 'q1' }),
        msg({ id: 'p2', type: 'prompt', content: 'q2' }),
        msg({ id: 'e1', type: 'error', content: 'stalled', code: 'ASK_USER_QUESTION_STALL' }),
      ]
      const out = buildChatViewMessages(messages, null)
      expect(out.stalledPromptIds.has('p1')).toBe(true)
      expect(out.stalledPromptIds.has('p2')).toBe(true)
    })

    it('does NOT mark already-answered prompts as stalled (their answer is part of history)', () => {
      const messages: ChatMessage[] = [
        msg({ id: 'p1', type: 'prompt', content: 'q1', answered: 'yes' }),
        msg({ id: 'p2', type: 'prompt', content: 'q2' }),
        msg({ id: 'e1', type: 'error', content: 'stalled', code: 'ASK_USER_QUESTION_STALL' }),
      ]
      const out = buildChatViewMessages(messages, null)
      expect(out.stalledPromptIds.has('p1')).toBe(false)
      expect(out.stalledPromptIds.has('p2')).toBe(true)
    })

    it('uses the LAST stall as the boundary (later prompts are not stalled)', () => {
      const messages: ChatMessage[] = [
        msg({ id: 'p1', type: 'prompt', content: 'q1' }),
        msg({ id: 'e1', type: 'error', content: 'stalled', code: 'ASK_USER_QUESTION_STALL' }),
        msg({ id: 'p2', type: 'prompt', content: 'q2 — retry' }),
      ]
      const out = buildChatViewMessages(messages, null)
      expect(out.stalledPromptIds.has('p1')).toBe(true)
      // p2 is AFTER the stall error, so it's a fresh retry prompt — not stalled.
      expect(out.stalledPromptIds.has('p2')).toBe(false)
    })

    it('ignores error bubbles with a different code', () => {
      const messages: ChatMessage[] = [
        msg({ id: 'p1', type: 'prompt', content: 'q1' }),
        msg({ id: 'e1', type: 'error', content: 'other', code: 'stream_stall' }),
      ]
      const out = buildChatViewMessages(messages, null)
      expect(out.stalledPromptIds.size).toBe(0)
    })

    // #5793 — the multi-select / multi-question teardown codes carry the same
    // "Tap Retry" affordance as ASK_USER_QUESTION_STALL, so they must also
    // suppress the now-dead prompt.
    it.each([
      'ASK_USER_QUESTION_MULTISELECT_UNSUPPORTED',
      'ASK_USER_QUESTION_MULTISELECT_UNAVAILABLE',
      'ASK_USER_QUESTION_MULTISELECT_EMPTY',
      'ASK_USER_QUESTION_MULTISELECT_BUSY',
      'ASK_USER_QUESTION_MULTI_QUESTION_UNSUPPORTED',
    ])('marks unanswered prompts before a %s error as stalled', (code) => {
      const messages: ChatMessage[] = [
        msg({ id: 'p1', type: 'prompt', content: 'q1' }),
        msg({ id: 'e1', type: 'error', content: 'teardown', code }),
      ]
      const out = buildChatViewMessages(messages, null)
      expect(out.stalledPromptIds.has('p1')).toBe(true)
    })
  })

  // #4975 — when the LLM interrupts a text content block to call a tool,
  // the store records [response(pre), tool_use, response(post)]. The
  // post-#4889 handler peels any mid-word trailing fragment off the prior
  // slot and seeds the continuation so the word reassembles. The renderer
  // pipeline must surface the resulting shape as a clean
  // response → tool → response triad with no mid-word artifacts.
  describe('post-tool continuation shape after mid-word peel (#4975)', () => {
    it('renders coalesced response → tool → response with the word reassembled in the post-tool bubble', () => {
      // Simulates the store shape AFTER handleStreamDelta's mid-word peel:
      // the trailing "Del" has been moved from the pre-tool bubble into
      // the continuation, so "Delegating" lives entirely in the post-tool
      // response.
      const messages: ChatMessage[] = [
        msg({
          id: 'resp-1',
          type: 'response',
          content: 'Starting Phase 1 — agent-review on PR #3.',
          timestamp: 1,
        }),
        msg({
          id: 'toolu_a',
          type: 'tool_use',
          content: '',
          tool: 'Task',
          timestamp: 2,
        }),
        msg({
          id: 'resp-1-cont-3',
          type: 'response',
          content: 'Delegating the deep review to an independent reviewer agent.',
          timestamp: 3,
        }),
      ]
      const out = buildChatViewMessages(messages, null)
      const types = out.chatMessages.map(m => m.type)
      // Singleton tool_use stays as `tool_use` (no `tool_group` collapse
      // for one-tool runs), so the visual order matches the store order.
      expect(types).toEqual(['response', 'tool_use', 'response'])
      const contents = out.chatMessages.map(m => m.content)
      expect(contents[0]).toBe('Starting Phase 1 — agent-review on PR #3.')
      expect(contents[2]).toBe('Delegating the deep review to an independent reviewer agent.')
      // The word "Delegating" is intact in the continuation bubble — no
      // mid-word "Del" orphan on the pre-tool side.
      expect(contents[0]).not.toMatch(/Del$/)
      expect(contents[2]).toMatch(/^Delegating/)
      // No orphan fragments — the prior bubble ends at a clean sentence
      // boundary (period), the continuation starts at the reassembled
      // word.
      const joined = contents.filter((_, i) => types[i] === 'response').join('\n\n')
      expect(joined).toContain('Delegating')
      expect(joined).not.toContain('Del\n\nDel')
      expect(joined).not.toMatch(/Del\negating/)
    })
  })

  // #6799 — global compact chat filter (mobile parity): hide all tool_use +
  // thinking rows session-wide via a shared pipeline flag, mirroring mobile's
  // `chatFilterCompact` pre-filter so both clients agree on WHAT is hidden.
  describe('compact chat filter — hideToolAndThinking (#6799)', () => {
    it('drops tool_use and thinking rows when the flag is on', () => {
      const messages = [
        msg({ id: 'u1', type: 'user_input', content: 'do a thing' }),
        msg({ id: 'th1', type: 'thinking', content: 'planning' }),
        msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
        msg({ id: 'r1', type: 'response', content: 'done' }),
      ]
      const out = buildChatViewMessages(messages, null, { hideToolAndThinking: true })
      // Only the conversation rows survive — the tool + thinking are hidden.
      expect(out.chatMessages.map(m => m.id)).toEqual(['u1', 'r1'])
      expect(out.chatMessages.map(m => m.type)).toEqual(['user_input', 'response'])
    })

    it('does not collapse a run of hidden tools into a tool_group when the flag is on', () => {
      const messages = [
        msg({ id: 'u1', type: 'user_input', content: 'do many things' }),
        msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
        msg({ id: 't2', type: 'tool_use', content: '', tool: 'Read' }),
        msg({ id: 'r1', type: 'response', content: 'done' }),
      ]
      const out = buildChatViewMessages(messages, null, { hideToolAndThinking: true })
      // The tools are filtered out BEFORE grouping, so no synthetic tool_group
      // row is emitted and the payload map stays empty.
      expect(out.chatMessages.map(m => m.type)).toEqual(['user_input', 'response'])
      expect(out.chatToolGroupPayloads.size).toBe(0)
      // The tail is the last surviving conversation row, not a group id.
      expect(out.chatTailMessageId).toBe('r1')
    })

    it('is a no-op equal to the default when the flag is off or omitted', () => {
      const messages = [
        msg({ id: 'u1', type: 'user_input', content: 'go' }),
        msg({ id: 'th1', type: 'thinking', content: 'planning' }),
        msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
        msg({ id: 't2', type: 'tool_use', content: '', tool: 'Read' }),
        msg({ id: 'r1', type: 'response', content: 'done' }),
      ]
      const off = buildChatViewMessages(messages, null, { hideToolAndThinking: false })
      const omitted = buildChatViewMessages(messages, null)
      const offTypes = off.chatMessages.map(m => m.type)
      // Filter off leaves the full pipeline behaviour intact (thinking standalone,
      // the 2-tool run collapsed to a tool_group).
      expect(offTypes).toEqual(['user_input', 'thinking', 'tool_group', 'response'])
      expect(omitted.chatMessages.map(m => m.type)).toEqual(offTypes)
      expect(off.chatToolGroupPayloads.size).toBe(1)
    })

    it('keeps storeMsgMap complete (hidden rows stay resolvable for the renderer)', () => {
      const messages = [
        msg({ id: 'u1', type: 'user_input', content: 'go' }),
        msg({ id: 't1', type: 'tool_use', content: '', tool: 'Bash' }),
      ]
      const out = buildChatViewMessages(messages, null, { hideToolAndThinking: true })
      // The tool row is hidden from the visible list but still present in the
      // lookup map — the map is built from the unfiltered storeMessages.
      expect(out.chatMessages.map(m => m.id)).toEqual(['u1'])
      expect(out.storeMsgMap.get('t1')?.tool).toBe('Bash')
    })
  })

  describe('isHiddenInCompactMode (#6799)', () => {
    it('hides exactly tool_use and thinking', () => {
      expect(isHiddenInCompactMode('tool_use')).toBe(true)
      expect(isHiddenInCompactMode('thinking')).toBe(true)
    })

    it('keeps conversation and action rows visible', () => {
      for (const type of ['response', 'user_input', 'prompt', 'error', 'system'] as const) {
        expect(isHiddenInCompactMode(type)).toBe(false)
      }
    })
  })

  describe('toChatViewMessage', () => {
    it('maps `prompt` → `response` (legacy ChatViewMessage discriminator)', () => {
      const m = msg({ id: 'p1', type: 'prompt', content: 'pick one' })
      const v = toChatViewMessage(m)
      expect(v.type).toBe('response')
      expect(v.id).toBe('p1')
    })

    it('propagates the structured `code` for error bubbles (#4476)', () => {
      const m = msg({
        id: 'e1',
        type: 'error',
        content: 'oops',
        code: 'stream_stall',
      })
      const v = toChatViewMessage(m)
      expect(v.code).toBe('stream_stall')
    })

    it('omits `code` when undefined (keeps test snapshots clean)', () => {
      const m = msg({ id: 'r1', type: 'response', content: 'hi' })
      const v = toChatViewMessage(m)
      expect('code' in v).toBe(false)
    })

    it('propagates user-message attachments so the transcript can preview them (#6632)', () => {
      const attachments = [
        { id: 'a1', type: 'image' as const, uri: 'data:image/png;base64,xxx', name: 'shot.png', mediaType: 'image/png', size: 12 },
      ]
      const v = toChatViewMessage(msg({ id: 'u1', type: 'user_input', content: 'see this', attachments }))
      expect(v.attachments).toEqual(attachments)
    })

    it('omits `attachments` when absent or empty', () => {
      expect('attachments' in toChatViewMessage(msg({ id: 'u1', type: 'user_input', content: 'no files' }))).toBe(false)
      expect('attachments' in toChatViewMessage(msg({ id: 'u2', type: 'user_input', content: 'empty', attachments: [] }))).toBe(false)
    })

    it('does NOT propagate attachments for a non-user_input message (contract: user messages only)', () => {
      const attachments = [{ id: 'a1', type: 'image' as const, uri: 'data:image/png;base64,x', name: 'x.png', mediaType: 'image/png', size: 1 }]
      expect('attachments' in toChatViewMessage(msg({ id: 'r1', type: 'response', content: 'hi', attachments }))).toBe(false)
    })

    it('propagates the footer-stat duration + tokens on thinking rows (#6391)', () => {
      const v = toChatViewMessage(
        msg({ id: 't1', type: 'thinking', content: 'reasoning', thinkingDurationMs: 4200, thinkingTokens: 128 }),
      )
      expect(v.thinkingDurationMs).toBe(4200)
      expect(v.thinkingTokens).toBe(128)
    })

    it('propagates duration alone when tokens are absent (claude SDK/BYOK) (#6391)', () => {
      const v = toChatViewMessage(msg({ id: 't1', type: 'thinking', content: 'x', thinkingDurationMs: 900 }))
      expect(v.thinkingDurationMs).toBe(900)
      expect('thinkingTokens' in v).toBe(false)
    })

    it('omits the footer-stat fields on a thinking row that carries none (old sessions) (#6391)', () => {
      const v = toChatViewMessage(msg({ id: 't1', type: 'thinking', content: 'x' }))
      expect('thinkingDurationMs' in v).toBe(false)
      expect('thinkingTokens' in v).toBe(false)
    })

    it('does NOT propagate footer-stat fields onto a non-thinking row (contract: thinking only) (#6391)', () => {
      const v = toChatViewMessage(
        msg({ id: 'r1', type: 'response', content: 'hi', thinkingDurationMs: 4200, thinkingTokens: 128 }),
      )
      expect('thinkingDurationMs' in v).toBe(false)
      expect('thinkingTokens' in v).toBe(false)
    })
  })

  describe('formatThinkingDuration (#6391)', () => {
    it('keeps one decimal under 10s', () => {
      expect(formatThinkingDuration(4200)).toBe('4.2s')
      expect(formatThinkingDuration(300)).toBe('0.3s')
      expect(formatThinkingDuration(0)).toBe('0.0s')
    })

    it('rounds to whole seconds at 10s and above', () => {
      expect(formatThinkingDuration(19000)).toBe('19s')
      expect(formatThinkingDuration(19400)).toBe('19s')
      expect(formatThinkingDuration(19600)).toBe('20s')
      expect(formatThinkingDuration(10000)).toBe('10s')
    })
  })

  describe('lastThinkingLines (#8514)', () => {
    it('returns everything when there are fewer lines than the window', () => {
      expect(lastThinkingLines('a\nb', 5)).toBe('a\nb')
    })
    it('returns everything at exactly the window size', () => {
      expect(lastThinkingLines('1\n2\n3', 3)).toBe('1\n2\n3')
    })
    it('keeps only the last N lines of many', () => {
      expect(lastThinkingLines('1\n2\n3\n4\n5\n6\n7', 3)).toBe('5\n6\n7')
    })
    it('ignores one trailing newline instead of counting an empty line', () => {
      expect(lastThinkingLines('1\n2\n3\n4\n', 3)).toBe('2\n3\n4')
    })
    it('returns an empty string for empty text', () => {
      expect(lastThinkingLines('')).toBe('')
    })
    it('trims a very long line to its tail', () => {
      const out = lastThinkingLines('x'.repeat(5000) + 'END', 5, 100)
      expect(out.length).toBe(100)
      expect(out.endsWith('END')).toBe(true)
    })
    it('does not split a surrogate pair at the character cap', () => {
      // 'a' + one astral char (two UTF-16 units) + 'bc': a cap of 3 cuts between the pair's halves.
      const out = lastThinkingLines('a\u{1F600}bc', 5, 3)
      expect(out).toBe('bc')
      expect(/[\udc00-\udfff]/.test(out[0] ?? '')).toBe(false)
    })
    it('defaults to THINKING_WINDOW_LINES lines', () => {
      const text = Array.from({ length: THINKING_WINDOW_LINES + 3 }, (_, i) => `l${i}`).join('\n')
      expect(lastThinkingLines(text).split('\n')).toHaveLength(THINKING_WINDOW_LINES)
    })
  })

  describe('formatThinkingFooter (#6391)', () => {
    it('composes duration + tokens', () => {
      expect(formatThinkingFooter({ durationMs: 4200, tokens: 128 })).toBe('thought for 4.2s · 128 tokens')
    })

    it('renders duration alone when tokens are absent (claude SDK/BYOK)', () => {
      expect(formatThinkingFooter({ durationMs: 4200 })).toBe('thought for 4.2s')
    })

    it('renders tokens alone when only a token count is present', () => {
      expect(formatThinkingFooter({ tokens: 128 })).toBe('128 tokens')
    })

    it('returns "" when neither stat is present, so the caller falls back to "Thought"', () => {
      expect(formatThinkingFooter({})).toBe('')
    })

    it('drops malformed (negative / non-finite) inputs rather than rendering them', () => {
      expect(formatThinkingFooter({ durationMs: -5, tokens: 128 })).toBe('128 tokens')
      expect(formatThinkingFooter({ durationMs: Number.NaN, tokens: Number.POSITIVE_INFINITY })).toBe('')
    })
  })
})


it('hides legacy server-assigned user bubbles before settlement, with or without a not-sent mark (#10147)', () => {
  for (const notSent of [undefined, 'daemon_restarted']) {
    const out = buildChatViewMessages([
      msg({ id: 'srv-existing', type: 'user_input', content: 'internal wake', notSent }),
      msg({ id: 'client-existing', type: 'user_input', content: 'mine', notSent }),
    ], null)
    expect(out.chatMessages.map((m) => m.id)).toEqual(['client-existing'])
    expect(out.displayGroups.flatMap((g) => g.type === 'single' ? [g.message.id] : g.messages.map((m) => m.id))).toEqual(['client-existing'])
    expect(out.chatMessages[0]?.notSent).toBe(notSent)
  }
})
