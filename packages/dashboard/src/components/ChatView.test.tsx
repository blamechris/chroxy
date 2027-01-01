/**
 * ChatView + ThinkingDots tests (#1156)
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react'
import { ChatView, type ChatViewMessage } from './ChatView'
import { applyInputAcknowledgement, uncertainDeliveryIds, buildChatViewMessages, THINKING_WINDOW_LINES } from '@chroxy/store-core'
import { ThinkingDots } from './ThinkingDots'
import { writeText } from '../utils/clipboard'
import * as fs from 'fs'
import * as path from 'path'

vi.mock('../utils/clipboard', () => ({ writeText: vi.fn() }))
const mockWriteText = vi.mocked(writeText)

const componentsCss = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf-8')

afterEach(() => {
  cleanup()
  mockWriteText.mockReset()
})

function makeMessages(count: number): ChatViewMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}`,
    type: 'response' as const,
    content: `Message ${i}`,
    timestamp: Date.now() - (count - i) * 1000,
  }))
}

describe('ChatView', () => {
  it('renders messages', () => {
    const messages = makeMessages(3)
    render(<ChatView messages={messages} isStreaming={false} />)
    expect(screen.getByText('Message 0')).toBeInTheDocument()
    expect(screen.getByText('Message 1')).toBeInTheDocument()
    expect(screen.getByText('Message 2')).toBeInTheDocument()
  })

  it('renders the kept-session notice a deleted scheduled task leaves in its session (#9286)', () => {
    const content = 'Scheduled task "nightly" was deleted, but this session was kept open instead of being closed, because its worktree holds unsaved work: ignored files (build output, node_modules, a local .env...): .env. It is an ordinary session now and nothing has been removed. Review the worktree, then close the session yourself to remove it.'
    render(<ChatView messages={[{ id: 'kept', type: 'system', content, timestamp: 1 }]} isStreaming={false} />)
    expect(screen.getByText(/was kept open instead of being closed/)).toBeInTheDocument()
    expect(screen.getByText(/close the session yourself/)).toBeInTheDocument()
  })

  it('renders the "Not sent" Stop notice as a system row, via the real chat pipeline (#9069)', () => {
    const content = 'Not sent \u2014 Stop discarded 2 queued messages: \u201cone\u201d, \u201ctwo\u201d'
    const { chatMessages } = buildChatViewMessages([
      { id: 'u1', type: 'user_input', content: 'hi', timestamp: 1 },
      {
        id: 'queue-discarded-1', type: 'system', content, timestamp: 2,
        discardedFollowUps: [{ id: 'a', preview: 'one' }, { id: 'b', preview: 'two' }],
      },
    ], null)
    const { container } = render(<ChatView messages={chatMessages as ChatViewMessage[]} isStreaming={false} />)
    const text = screen.getByText(/Not sent \u2014 Stop discarded 2 queued messages/)
    expect(text).toBeInTheDocument()
    expect(text.closest('.msg-row-system')).not.toBeNull()
    expect(container.querySelectorAll('.msg-row-system')).toHaveLength(1)
  })

  it('shows the copy control only on finished, non-empty response bubbles (#6631)', () => {
    const messages: ChatViewMessage[] = [
      { id: 'r-done', type: 'response', content: 'finished answer', timestamp: 1 },
      { id: 'r-stream', type: 'response', content: 'partial…', timestamp: 2, isStreaming: true },
      { id: 'r-empty', type: 'response', content: '   ', timestamp: 3 },
      { id: 'tool', type: 'tool_use', content: 'tool text', timestamp: 4 },
      { id: 'sys', type: 'system', content: 'system note', timestamp: 5 },
      { id: 'usr', type: 'user_input', content: 'my question', timestamp: 6 },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    // Exactly one — the finished, non-empty response. A regression that dropped
    // the `!isStreaming` / `type === 'response'` / non-empty gate would fail here.
    expect(screen.queryAllByTestId('msg-copy-button')).toHaveLength(1)
  })

  describe('per-code-block copy button (#6793)', () => {
    it('renders one copy button per fenced code block, independent of the whole-message copy control', () => {
      const messages: ChatViewMessage[] = [
        {
          id: 'r1',
          type: 'response',
          content: 'here are two snippets\n\n```js\nconst a = 1\n```\n\nand\n\n```py\ndef b(): pass\n```',
          timestamp: 1,
        },
      ]
      render(<ChatView messages={messages} isStreaming={false} />)
      expect(screen.getAllByTestId('code-copy-button')).toHaveLength(2)
      // The whole-message CopyButton still renders alongside them.
      expect(screen.getAllByTestId('msg-copy-button')).toHaveLength(1)
    })

    it('clicking a code block\'s copy button copies ONLY that block\'s text, not the whole message', async () => {
      mockWriteText.mockResolvedValue(true)
      const messages: ChatViewMessage[] = [
        {
          id: 'r1',
          type: 'response',
          content: 'intro text\n\n```js\nconst first = 1\n```\n\nmiddle text\n\n```js\nconst second = 2\n```',
          timestamp: 1,
        },
      ]
      render(<ChatView messages={messages} isStreaming={false} />)
      const buttons = screen.getAllByTestId('code-copy-button')
      expect(buttons).toHaveLength(2)
      fireEvent.click(buttons[1]!)
      await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1))
      expect(mockWriteText).toHaveBeenCalledWith('const second = 2\n')
      // Never called with the raw markdown source or the other block's text.
      expect(mockWriteText).not.toHaveBeenCalledWith(messages[0]!.content)
      expect(mockWriteText).not.toHaveBeenCalledWith('const first = 1\n')
    })

    it('shows a transient copied indicator on the clicked button without affecting the others', async () => {
      mockWriteText.mockResolvedValue(true)
      const messages: ChatViewMessage[] = [
        { id: 'r1', type: 'response', content: '```\nblock one\n```\n\n```\nblock two\n```', timestamp: 1 },
      ]
      render(<ChatView messages={messages} isStreaming={false} />)
      const codeCopyButtons = screen.getAllByTestId('code-copy-button')
      const first = codeCopyButtons[0]!
      const second = codeCopyButtons[1]!
      fireEvent.click(first)
      await waitFor(() => expect(first).toHaveAttribute('data-copied', 'true'))
      expect(second).not.toHaveAttribute('data-copied')
    })

    it('clicking the copy button does not trigger the #6625 markdown link-click handler on the same container', () => {
      // A code block sits in the same dangerouslySetInnerHTML container as any
      // rendered links; the copy click must not fall through to link handling.
      mockWriteText.mockResolvedValue(true)
      const messages: ChatViewMessage[] = [
        { id: 'r1', type: 'response', content: 'see https://example.com\n\n```\nsnippet\n```', timestamp: 1 },
      ]
      render(<ChatView messages={messages} isStreaming={false} />)
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
      fireEvent.click(screen.getByTestId('code-copy-button'), { metaKey: true })
      expect(openSpy).not.toHaveBeenCalled()
      openSpy.mockRestore()
    })
  })

  it('previews image + document attachments on a sent user message (#6632)', () => {
    const messages: ChatViewMessage[] = [
      {
        id: 'u1',
        type: 'user_input',
        content: 'here you go',
        timestamp: 1,
        attachments: [
          { id: 'img-1', type: 'image', uri: 'data:image/png;base64,abc', name: 'shot.png', mediaType: 'image/png', size: 10 },
          { id: 'doc-1', type: 'document', uri: 'blob:x', name: 'notes.pdf', mediaType: 'application/pdf', size: 20 },
          // #6632: a resumed-session image whose data: URI was stripped by
          // persistence → renders a filename chip, NOT a broken <img>.
          { id: 'img-stripped', type: 'image', uri: '[data stripped]', name: 'old.png', mediaType: 'image/png', size: 0 },
        ],
      },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    const img = screen.getByTestId('msg-attachment-image-img-1')
    expect(img).toHaveAttribute('src', 'data:image/png;base64,abc')
    expect(img).toHaveAttribute('alt', 'shot.png')
    expect(screen.getByTestId('msg-attachment-doc-doc-1')).toHaveTextContent('notes.pdf')
    // stripped image → chip fallback (filename shown), no broken <img>
    expect(screen.queryByTestId('msg-attachment-image-img-stripped')).not.toBeInTheDocument()
    expect(screen.getByTestId('msg-attachment-doc-img-stripped')).toHaveTextContent('old.png')
  })

  it('shows a sent attachment name without direction overrides, in the chip and its title (#6763)', () => {
    const name = `report${String.fromCharCode(0x202e)}gnp.pdf`
    const messages: ChatViewMessage[] = [{
      id: 'u3', type: 'user_input', content: 'see', timestamp: 1,
      attachments: [{ id: 'doc-bidi', type: 'document', uri: '', name, mediaType: 'application/pdf', size: 3 }],
    }]
    render(<ChatView messages={messages} isStreaming={false} />)
    const chip = screen.getByTestId('msg-attachment-doc-doc-bidi')
    expect(chip.textContent!.includes(String.fromCharCode(0x202e))).toBe(false)
    expect(chip).toHaveTextContent('reportgnp.pdf')
    expect(chip.getAttribute('title')).toBe('reportgnp.pdf')
  })

  it('renders no attachment container on a message without attachments (#6632)', () => {
    render(<ChatView messages={[{ id: 'u2', type: 'user_input', content: 'plain', timestamp: 1 }]} isStreaming={false} />)
    expect(screen.queryByTestId('msg-attachments-u2')).not.toBeInTheDocument()
  })

  it('renders thinking as a collapsed disclosure (chat redesign #6391)', () => {
    const messages: ChatViewMessage[] = [
      { id: 't1', type: 'thinking', content: 'deep-secret-reasoning', timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    const toggle = screen.getByTestId('thinking-toggle')
    expect(toggle).toHaveTextContent('Thought')
    // collapsed by default — the full reasoning is hidden
    expect(screen.queryByText('deep-secret-reasoning')).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(screen.getByText('deep-secret-reasoning')).toBeInTheDocument()
  })

  // #6756 — real streamed reasoning content feeds ThinkingBody, with the
  // "Thinking…" vs "Thought" label driven by the `thinkingStreaming` flag
  // (distinct from the response `isStreaming`).
  it('labels ThinkingBody "Thinking…" while thinkingStreaming and reveals real content (#6756)', () => {
    const messages: ChatViewMessage[] = [
      { id: 'msg-1-thinking-0', type: 'thinking', content: 'weighing the options', thinkingStreaming: true, timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    const toggle = screen.getByTestId('thinking-toggle')
    expect(toggle).toHaveTextContent('Thinking…')
    fireEvent.click(toggle)
    expect(screen.getByText('weighing the options')).toBeInTheDocument()
  })

  it('flips ThinkingBody to "Thought" once thinkingStreaming is false (#6756)', () => {
    const messages: ChatViewMessage[] = [
      { id: 'msg-1-thinking-0', type: 'thinking', content: 'settled reasoning', thinkingStreaming: false, timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    expect(screen.getByTestId('thinking-toggle')).toHaveTextContent('Thought')
  })

  // #6391 footer-stat — a finished thinking bubble carrying a measured duration
  // (+ token count) renders the compact `thought for Xs · N tokens` footer in
  // place of the bare "Thought" label.
  it('renders the footer-stat "thought for Xs · N tokens" when duration + tokens are present (#6391)', () => {
    const messages: ChatViewMessage[] = [
      { id: 't1', type: 'thinking', content: 'reasoning', thinkingStreaming: false, thinkingDurationMs: 4200, thinkingTokens: 128, timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    expect(screen.getByTestId('thinking-toggle')).toHaveTextContent('thought for 4.2s · 128 tokens')
  })

  it('renders the footer-stat with duration alone when tokens are absent (claude SDK/BYOK) (#6391)', () => {
    const messages: ChatViewMessage[] = [
      { id: 't1', type: 'thinking', content: 'reasoning', thinkingStreaming: false, thinkingDurationMs: 19000, timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    const toggle = screen.getByTestId('thinking-toggle')
    expect(toggle).toHaveTextContent('thought for 19s')
    expect(toggle).not.toHaveTextContent('tokens')
  })

  it('degrades to a bare "Thought" when no footer-stat is present (old sessions) (#6391)', () => {
    const messages: ChatViewMessage[] = [
      { id: 't1', type: 'thinking', content: 'reasoning', thinkingStreaming: false, timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    const toggle = screen.getByTestId('thinking-toggle')
    expect(toggle).toHaveTextContent('Thought')
    expect(toggle).not.toHaveTextContent('thought for')
  })

  it('shows "Thinking…" (not the footer) while streaming even if a stale duration is set (#6391)', () => {
    const messages: ChatViewMessage[] = [
      { id: 't1', type: 'thinking', content: 'reasoning', thinkingStreaming: true, thinkingDurationMs: 4200, timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    const toggle = screen.getByTestId('thinking-toggle')
    expect(toggle).toHaveTextContent('Thinking…')
    expect(toggle).not.toHaveTextContent('thought for')
  })

  // #8514 — live window while streaming, collapsed line once it ends.
  describe('live thinking window (#8514)', () => {
    const lines = Array.from({ length: 9 }, (_, i) => `reasoning-line-${i + 1}`).join('\n')
    const think = (over: Partial<ChatViewMessage>): ChatViewMessage[] => [
      { id: 't1', type: 'thinking', content: lines, timestamp: 1, ...over },
    ]

    it('shows only the last lines in a window while the block streams', () => {
      render(<ChatView messages={think({ thinkingStreaming: true })} isStreaming={false} />)
      const win = screen.getByTestId('thinking-window')
      expect(win).toHaveTextContent('reasoning-line-9')
      expect(win).toHaveTextContent('reasoning-line-5')
      expect(win).not.toHaveTextContent('reasoning-line-4')
    })

    it('follows new text: the window moves with the tail', () => {
      const { rerender } = render(<ChatView messages={think({ thinkingStreaming: true })} isStreaming={false} />)
      rerender(<ChatView messages={think({ thinkingStreaming: true, content: lines + '\nreasoning-line-10' })} isStreaming={false} />)
      const win = screen.getByTestId('thinking-window')
      expect(win).toHaveTextContent('reasoning-line-10')
      expect(win).not.toHaveTextContent('reasoning-line-5')
    })

    it('takes its line count from the shared constant (inline custom property)', () => {
      render(<ChatView messages={think({ thinkingStreaming: true })} isStreaming={false} />)
      expect((screen.getByTestId('thinking-window') as HTMLElement).style.getPropertyValue('--thinking-window-lines')).toBe(String(THINKING_WINDOW_LINES))
    })

    it('collapses to the "thought for" line when the block ends', () => {
      const { rerender } = render(<ChatView messages={think({ thinkingStreaming: true })} isStreaming={false} />)
      rerender(<ChatView messages={think({ thinkingStreaming: false, thinkingDurationMs: 4200 })} isStreaming={false} />)
      expect(screen.queryByTestId('thinking-window')).not.toBeInTheDocument()
      expect(screen.getByTestId('thinking-toggle')).toHaveTextContent('thought for 4.2s')
    })

    it('renders a replayed block collapsed, identical to a live block that ended', () => {
      const ended = think({ thinkingStreaming: false, thinkingDurationMs: 4200 })
      const first = render(<ChatView messages={think({ thinkingStreaming: true })} isStreaming={false} />)
      first.rerender(<ChatView messages={ended} isStreaming={false} />)
      const liveHtml = screen.getByTestId('thinking-toggle').closest('.thinking-body')!.outerHTML
      first.unmount()
      render(<ChatView messages={ended} isStreaming={false} />)
      expect(screen.queryByTestId('thinking-window')).not.toBeInTheDocument()
      expect(screen.getByTestId('thinking-toggle').closest('.thinking-body')!.outerHTML).toBe(liveHtml)
    })

    it('shows the full text on expand, in place of the window', () => {
      render(<ChatView messages={think({ thinkingStreaming: false })} isStreaming={false} />)
      fireEvent.click(screen.getByTestId('thinking-toggle'))
      expect(document.querySelector('.thinking-full')!.textContent).toBe(lines)
    })
  })

  it('surfaces a "[thinking truncated]" marker when the content hit the size cap (#6756)', () => {
    const messages: ChatViewMessage[] = [
      { id: 'msg-1-thinking-0', type: 'thinking', content: 'capped reasoning', thinkingStreaming: false, thinkingTruncated: true, timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    fireEvent.click(screen.getByTestId('thinking-toggle'))
    expect(screen.getByTestId('thinking-truncated')).toHaveTextContent('[thinking truncated]')
    // …and no marker without the flag.
    cleanup()
    render(
      <ChatView
        messages={[{ id: 't2', type: 'thinking', content: 'full reasoning', thinkingStreaming: false, timestamp: Date.now() }]}
        isStreaming={false}
      />,
    )
    fireEvent.click(screen.getByTestId('thinking-toggle'))
    expect(screen.queryByTestId('thinking-truncated')).not.toBeInTheDocument()
  })

  it('renders empty state when no messages', () => {
    render(<ChatView messages={[]} isStreaming={false} />)
    expect(screen.getByTestId('chat-view')).toBeInTheDocument()
  })

  it('renders the presence rail reflecting the chat-activity state (chat redesign #6392)', () => {
    render(<ChatView messages={makeMessages(2)} isStreaming={false} chatActivityState="thinking" />)
    const rail = screen.getByTestId('presence-rail')
    expect(rail).toHaveAttribute('data-activity-state', 'thinking')
    // ambient decoration — hidden from assistive tech
    expect(rail).toHaveAttribute('aria-hidden', 'true')
  })

  it('defaults the presence rail to idle when no activity state is given (chat redesign #6392)', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming={false} />)
    expect(screen.getByTestId('presence-rail')).toHaveAttribute('data-activity-state', 'idle')
  })

  it('paints the presence rail with the in-flight tool colour via --rail-color (chat redesign #6392)', () => {
    const { rerender } = render(
      <ChatView messages={makeMessages(2)} isStreaming={false} chatActivityState="busy" inFlightToolColor="var(--accent-blue)" />,
    )
    const rail = screen.getByTestId('presence-rail')
    // Inline --rail-color wins the cascade so the busy rule paints the tool colour.
    expect(rail.style.getPropertyValue('--rail-color')).toBe('var(--accent-blue)')
    // No tool in flight → no override; the rail keeps its activity-state colour.
    rerender(<ChatView messages={makeMessages(2)} isStreaming={false} chatActivityState="busy" />)
    expect(screen.getByTestId('presence-rail').style.getPropertyValue('--rail-color')).toBe('')
  })

  it('the busy + thinking rail rules consume --rail-color (tool colour overrides); waiting/error stay fixed (chat redesign #6392)', () => {
    expect(componentsCss).toMatch(/presence-rail\[data-activity-state="busy"\]\s*\{[^}]*background:\s*var\(--rail-color,\s*var\(--accent-purple\)\)/)
    expect(componentsCss).toMatch(/presence-rail\[data-activity-state="thinking"\]\s*\{[^}]*background:\s*var\(--rail-color,\s*var\(--accent-blue\)\)/)
    // waiting + error keep their fixed signal colours — they must NOT read --rail-color.
    expect(componentsCss).not.toMatch(/presence-rail\[data-activity-state="waiting"\]\s*\{[^}]*--rail-color/)
    expect(componentsCss).not.toMatch(/presence-rail\[data-activity-state="error"\]\s*\{[^}]*--rail-color/)
  })

  // #7406 — `.chat-messages` is a scrollable region a keyboard-only reader had
  // no way to reach (axe `scrollable-region-focusable`, WCAG 2.1.1). These lock
  // in the fix: the container itself joins the tab order and carries an
  // exposed, accessible name — never `role="log"`, whose implicit
  // `aria-live="polite"` would announce every streamed token.
  describe('keyboard-focusable chat scroller (#7406)', () => {
    it('is focusable and exposes an accessible name via role="region" (#7406)', () => {
      render(<ChatView messages={makeMessages(3)} isStreaming={false} />)
      const container = screen.getByTestId('chat-messages')

      // Acceptance's own prove-it-red case: with `tabIndex` removed, `.focus()`
      // on a plain, non-focusable div is a no-op in jsdom (as in real browsers)
      // and `document.activeElement` stays `document.body` — this assertion
      // goes red on that mutant.
      container.focus()
      expect(document.activeElement).toBe(container)

      // `role="region"` + `aria-label` (not a bare `aria-label` on a generic
      // div) is what makes the name reliably announced — asserted the same way
      // assistive tech resolves it, via the accessible-name-aware role query.
      expect(screen.getByRole('region', { name: 'Conversation' })).toBe(container)
    })

    it('does not use role="log" (its implicit aria-live would spam every streamed token) (#7406)', () => {
      render(<ChatView messages={makeMessages(3)} isStreaming />)
      const container = screen.getByTestId('chat-messages')
      expect(container).not.toHaveAttribute('role', 'log')
      expect(container).toHaveAttribute('role', 'region')
    })

    it('gives the focused scroller a visible, design-token focus outline (#7406)', () => {
      // `.chat-view` clips with `overflow: hidden`, so the outline must be
      // INSET (negative offset) like the sidebar rows use, not the global
      // positive-offset default — a positive offset would be clipped on a
      // full-bleed container. Asserted against components.css (the generated
      // theme.css token file is never hand-edited — see CLAUDE.md).
      expect(componentsCss).toMatch(/\.chat-messages:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--border-focus\)[^}]*outline-offset:\s*-2px/)
    })
  })

  it('numbers queued follow-ups by send order when more than one is queued (chat redesign #6392)', () => {
    render(
      <ChatView
        messages={makeMessages(3)}
        isStreaming={false}
        queuedIds={new Set(['msg-1', 'msg-2'])}
        onCancelQueued={() => {}}
      />,
    )
    expect(screen.getByTestId('msg-queued-position-msg-1')).toHaveTextContent('#1')
    expect(screen.getByTestId('msg-queued-position-msg-2')).toHaveTextContent('#2')
  })

  it('omits the position for a single queued follow-up (chat redesign #6392)', () => {
    render(
      <ChatView
        messages={makeMessages(2)}
        isStreaming={false}
        queuedIds={new Set(['msg-1'])}
        onCancelQueued={() => {}}
      />,
    )
    // Still flagged as queued, just no redundant "#1".
    expect(screen.getByTestId('msg-queued-msg-1')).toBeInTheDocument()
    expect(screen.queryByTestId('msg-queued-position-msg-1')).not.toBeInTheDocument()
  })

  it('shows thinking dots when streaming', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming />)
    expect(screen.getByTestId('thinking-dots')).toBeInTheDocument()
  })

  it('hides thinking dots when not streaming', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming={false} />)
    expect(screen.queryByTestId('thinking-dots')).not.toBeInTheDocument()
  })

  it('shows thinking dots when busy but not streaming', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming={false} isBusy />)
    expect(screen.getByTestId('thinking-dots')).toBeInTheDocument()
  })

  it('hides thinking dots when not busy and not streaming', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming={false} isBusy={false} />)
    expect(screen.queryByTestId('thinking-dots')).not.toBeInTheDocument()
  })

  // #5953 — the streaming tail shows the labelled WorkingIndicator.
  it('shows the working indicator with the generic default label when streaming', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming />)
    expect(screen.getByTestId('working-indicator')).toBeInTheDocument()
    expect(screen.getByTestId('working-label')).toHaveTextContent('Agent is working…')
  })

  it('surfaces the in-flight activity via workingLabel', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming workingLabel="Running Bash…" />)
    expect(screen.getByTestId('working-label')).toHaveTextContent('Running Bash…')
  })

  it('hides the working indicator when idle', () => {
    render(<ChatView messages={makeMessages(1)} isStreaming={false} isBusy={false} workingLabel="Running Bash…" />)
    expect(screen.queryByTestId('working-indicator')).not.toBeInTheDocument()
  })

  it('shows scroll-to-bottom button when scrolled up', async () => {
    const messages = makeMessages(3)
    render(<ChatView messages={messages} isStreaming={false} />)
    const container = screen.getByTestId('chat-messages')
    // #8514 — let the mount pin's frame pass: while it is held the component is
    // 'keeping the view at the bottom' and a same-position event reads as growth.
    await act(async () => { await new Promise(r => setTimeout(r, 50)) })

    // Simulate scroll event with user scrolled up
    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 0, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    fireEvent.scroll(container)

    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
  })

  // #5939 (epic #5935 ④): queued send-while-busy follow-ups render a "Queued"
  // badge + cancel affordance on the matching user_input bubble.
  describe('queued-message badge (#5939)', () => {
    const userMsg: ChatViewMessage = { id: 'uin-1', type: 'user_input', content: 'follow-up', timestamp: Date.now() }

    it('renders a Queued badge on a user bubble whose id is in queuedIds', () => {
      render(<ChatView messages={[userMsg]} isStreaming queuedIds={new Set(['uin-1'])} />)
      expect(screen.getByTestId('msg-queued-uin-1')).toBeInTheDocument()
      expect(screen.getByText('Queued')).toBeInTheDocument()
    })

    // #9795: a follow-up a Stop discarded keeps its bubble and says "Not sent".
    it('draws "Not sent" on a marked user bubble, with its whole text and no Queued label or controls', () => {
      const long = 'z'.repeat(300)
      const marked: ChatViewMessage = { ...userMsg, content: long, notSent: 'interrupted' }
      render(
        <ChatView messages={[marked]} isStreaming queuedIds={new Set(['uin-1'])} onCancelQueued={() => {}} onEditQueued={() => {}} />,
      )
      expect(screen.getByTestId('msg-not-sent-uin-1')).toHaveTextContent('Not sent')
      expect(screen.queryByText('Queued')).not.toBeInTheDocument()
      expect(screen.queryByTestId('msg-queued-uin-1')).not.toBeInTheDocument()
      expect(screen.queryByTestId('msg-queued-cancel-uin-1')).not.toBeInTheDocument()
      expect(screen.queryByTestId('msg-queued-edit-uin-1')).not.toBeInTheDocument()
      expect((screen.getByTestId('msg-uin-1').textContent ?? '').includes(long)).toBe(true)
    })

    it('#10088: a not-sent bubble offers Edit that hands its text to onRestoreNotSent', () => {
      const onRestoreNotSent = vi.fn()
      render(<ChatView messages={[{ ...userMsg, content: 'put me back', notSent: 'refused' }]} isStreaming={false} onRestoreNotSent={onRestoreNotSent} restorableNotSentIds={new Set(['uin-1'])} />)
      fireEvent.click(screen.getByTestId('msg-not-sent-restore-uin-1'))
      expect(onRestoreNotSent).toHaveBeenCalledWith('uin-1', 'put me back')
    })

    it('#10088: a marked bubble this client holds no restorable record for gets no Edit', () => {
      render(<ChatView messages={[{ ...userMsg, notSent: 'interrupted' }]} isStreaming={false} onRestoreNotSent={() => {}} restorableNotSentIds={new Set(['someone-else'])} />)
      expect(screen.getByTestId('msg-not-sent-uin-1')).toBeInTheDocument()
      expect(screen.queryByTestId('msg-not-sent-restore-uin-1')).not.toBeInTheDocument()
    })

    it('#10088: a bubble that is not marked has no restore control', () => {
      render(<ChatView messages={[userMsg]} isStreaming={false} onRestoreNotSent={() => {}} />)
      expect(screen.queryByTestId('msg-not-sent-restore-uin-1')).not.toBeInTheDocument()
    })

    it('a bubble that is both marked and still in the queued set is not drawn dimmed as queued and is not counted in the queue positions', () => {
      const mk = (id: string, extra: Partial<ChatViewMessage> = {}): ChatViewMessage =>
        ({ id, type: 'user_input', content: id, timestamp: Date.now(), ...extra })
      render(
        <ChatView
          messages={[mk('a'), mk('b', { notSent: 'interrupted' }), mk('c')]}
          isStreaming
          queuedIds={new Set(['a', 'b', 'c'])}
          onCancelQueued={() => {}}
        />,
      )
      const rowClass = (id: string) => (screen.getByTestId(`msg-${id}`).querySelector('.msg') as HTMLElement).className
      expect(/\bqueued\b/.test(rowClass('b'))).toBe(false)
      expect(/\bqueued\b/.test(rowClass('a'))).toBe(true)
      expect(screen.queryByTestId('msg-queued-position-b')).not.toBeInTheDocument()
      expect(screen.getByTestId('msg-queued-position-a')).toHaveTextContent('#1')
      expect(screen.getByTestId('msg-queued-position-c')).toHaveTextContent('#2')
    })

    it('a lone waiting follow-up beside a marked one shows no "#1"', () => {
      const a: ChatViewMessage = { id: 'a', type: 'user_input', content: 'a', timestamp: Date.now() }
      const b: ChatViewMessage = { id: 'b', type: 'user_input', content: 'b', timestamp: Date.now(), notSent: 'interrupted' }
      render(<ChatView messages={[a, b]} isStreaming queuedIds={new Set(['a', 'b'])} onCancelQueued={() => {}} />)
      expect(screen.getByTestId('msg-queued-a')).toBeInTheDocument()
      expect(screen.queryByTestId('msg-queued-position-a')).not.toBeInTheDocument()
    })

    it('draws no "Not sent" on an unmarked user bubble, and a queued one still shows Queued', () => {
      render(<ChatView messages={[userMsg]} isStreaming={false} queuedIds={new Set()} />)
      expect(screen.queryByTestId('msg-not-sent-uin-1')).not.toBeInTheDocument()
      expect(screen.queryByText('Not sent')).not.toBeInTheDocument()
      cleanup()
      render(<ChatView messages={[userMsg]} isStreaming queuedIds={new Set(['uin-1'])} />)
      expect(screen.getByText('Queued')).toBeInTheDocument()
      expect(screen.queryByText('Not sent')).not.toBeInTheDocument()
    })

    it('carries the mark through buildChatViewMessages onto a user row only', () => {
      const rows = buildChatViewMessages([
        { id: 'a', type: 'user_input', content: 'x', timestamp: 1, notSent: 'interrupted' },
        { id: 'b', type: 'user_input', content: 'y', timestamp: 2 },
      ], null).chatMessages
      expect(rows.find((r) => r.id === 'a')?.notSent).toBe('interrupted')
      expect('notSent' in rows.find((r) => r.id === 'b')!).toBe(false)
    })

    it('does NOT render a badge when the id is not queued', () => {
      render(<ChatView messages={[userMsg]} isStreaming={false} queuedIds={new Set()} />)
      expect(screen.queryByTestId('msg-queued-uin-1')).not.toBeInTheDocument()
    })

    it('renders a cancel button that calls onCancelQueued with the message id', () => {
      const onCancelQueued = vi.fn()
      render(<ChatView messages={[userMsg]} isStreaming queuedIds={new Set(['uin-1'])} onCancelQueued={onCancelQueued} />)
      fireEvent.click(screen.getByTestId('msg-queued-cancel-uin-1'))
      expect(onCancelQueued).toHaveBeenCalledTimes(1)
      expect(onCancelQueued).toHaveBeenCalledWith('uin-1')
    })

    it('omits the cancel button when no onCancelQueued is supplied', () => {
      render(<ChatView messages={[userMsg]} isStreaming queuedIds={new Set(['uin-1'])} />)
      expect(screen.getByTestId('msg-queued-uin-1')).toBeInTheDocument()
      expect(screen.queryByTestId('msg-queued-cancel-uin-1')).not.toBeInTheDocument()
    })

    // #6628 — edit a still-queued follow-up: reopen its text in the composer and
    // cancel the queued entry.
    it('renders an edit button that calls onEditQueued with the id and message text', () => {
      const onEditQueued = vi.fn()
      render(<ChatView messages={[userMsg]} isStreaming queuedIds={new Set(['uin-1'])} queuedEditableIds={new Set(['uin-1'])} onEditQueued={onEditQueued} />)
      fireEvent.click(screen.getByTestId('msg-queued-edit-uin-1'))
      expect(onEditQueued).toHaveBeenCalledTimes(1)
      expect(onEditQueued).toHaveBeenCalledWith('uin-1', 'follow-up')
    })

    // Refs #6907 — Edit restores text only, so a queued message that is not
    // positively known to be text-only (files, a peer's, replayed) gets no Edit.
    it('a queued message with files has no Edit, an explanation, and Cancel still works', () => {
      const withFiles = {
        ...userMsg,
        attachments: [{ id: 'a1', type: 'document' as const, uri: 'file:///x.pdf', name: 'x.pdf', mediaType: 'application/pdf', size: 1 }],
      }
      const onEditQueued = vi.fn()
      const onCancelQueued = vi.fn()
      render(
        <ChatView messages={[withFiles]} isStreaming queuedIds={new Set(['uin-1'])}
          queuedEditableIds={new Set()} onEditQueued={onEditQueued} onCancelQueued={onCancelQueued} />,
      )
      expect(screen.queryByTestId('msg-queued-edit-uin-1')).not.toBeInTheDocument()
      expect(screen.getByTestId('msg-queued-edit-unavailable-uin-1')).toHaveTextContent('Edit unavailable. Cancel to resend.')
      fireEvent.click(screen.getByTestId('msg-queued-cancel-uin-1'))
      expect(onCancelQueued).toHaveBeenCalledWith('uin-1')
      expect(onEditQueued).not.toHaveBeenCalled()
    })

    it('withholds Edit from a queued message that shows attachments even if its id is marked editable (Refs #6907)', () => {
      const withFiles = {
        ...userMsg,
        attachments: [{ id: 'a1', type: 'document' as const, uri: 'file:///x.pdf', name: 'x.pdf', mediaType: 'application/pdf', size: 1 }],
      }
      render(
        <ChatView messages={[withFiles]} isStreaming queuedIds={new Set(['uin-1'])}
          queuedEditableIds={new Set(['uin-1'])} onEditQueued={() => {}} onCancelQueued={() => {}} />,
      )
      expect(screen.queryByTestId('msg-queued-edit-uin-1')).not.toBeInTheDocument()
      expect(screen.getByTestId('msg-queued-edit-unavailable-uin-1')).toBeInTheDocument()
    })

    it('an unknown queued message (not in the editable set, no previews) is treated as unsafe to edit', () => {
      render(<ChatView messages={[userMsg]} isStreaming queuedIds={new Set(['uin-1'])} onEditQueued={() => {}} onCancelQueued={() => {}} />)
      expect(screen.queryByTestId('msg-queued-edit-uin-1')).not.toBeInTheDocument()
      expect(screen.getByTestId('msg-queued-edit-unavailable-uin-1')).toBeInTheDocument()
      expect(screen.getByTestId('msg-queued-cancel-uin-1')).toBeInTheDocument()
    })

    it('omits the edit button when no onEditQueued is supplied', () => {
      render(<ChatView messages={[userMsg]} isStreaming queuedIds={new Set(['uin-1'])} onCancelQueued={() => {}} />)
      expect(screen.getByTestId('msg-queued-cancel-uin-1')).toBeInTheDocument()
      expect(screen.queryByTestId('msg-queued-edit-uin-1')).not.toBeInTheDocument()
    })
  })

  it('hides scroll-to-bottom when at bottom', () => {
    const messages = makeMessages(3)
    render(<ChatView messages={messages} isStreaming={false} />)
    const container = screen.getByTestId('chat-messages')

    // At bottom (scrollHeight - scrollTop - clientHeight < threshold)
    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 560, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    fireEvent.scroll(container)

    expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
  })

  it('scrolls to bottom when button clicked', async () => {
    const messages = makeMessages(3)
    render(<ChatView messages={messages} isStreaming={false} />)
    const container = screen.getByTestId('chat-messages')
    // #8514 — let the mount pin's frame pass: while it is held the component is
    // 'keeping the view at the bottom' and a same-position event reads as growth.
    await act(async () => { await new Promise(r => setTimeout(r, 50)) })

    // Simulate scrolled up
    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 0, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    fireEvent.scroll(container)

    fireEvent.click(screen.getByTestId('scroll-to-bottom'))
    expect(container.scrollTop).toBe(1000)
  })

  it('renders user_input messages', () => {
    const messages: ChatViewMessage[] = [
      { id: '1', type: 'user_input', content: 'Hello Claude', timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    expect(screen.getByText('Hello Claude')).toBeInTheDocument()
  })

  it('skips auto-scroll on idle rerender with same message count (#1180)', async () => {
    vi.useFakeTimers()
    const messages = makeMessages(3)
    const { rerender } = render(<ChatView messages={messages} isStreaming={false} />)
    const container = screen.getByTestId('chat-messages')

    // Setup: make scrollTop writable and simulate being at bottom
    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })

    // Let initial RAF settle
    await act(() => { vi.advanceTimersByTime(50) })

    // Simulate user scrolling up — set scrollTop away from bottom and fire scroll
    container.scrollTop = 200
    await act(() => { fireEvent.scroll(container) })

    // Rerender with same message count when not streaming — no scroll (user scrolled up)
    const sameCountMessages = makeMessages(3)
    rerender(<ChatView messages={sameCountMessages} isStreaming={false} />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(200)

    // #4652 — even when a new message arrives, a user who is actively
    // scrolled up should NOT be snapped back to the bottom. They keep
    // their reading position and can click the scroll-to-bottom button
    // (which appears) when they're ready. Previously the count-change
    // effect unconditionally reset `userScrolledUp` and scrolled — that
    // made history unreachable while an AskUserQuestion form was open
    // and downstream tool_use events kept arriving.
    const moreMessages = makeMessages(4)
    rerender(<ChatView messages={moreMessages} isStreaming={false} />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(200)
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('auto-scrolls on new message when user is at bottom (#4652)', async () => {
    vi.useFakeTimers()
    const messages = makeMessages(3)
    const { rerender } = render(<ChatView messages={messages} isStreaming={false} />)
    const container = screen.getByTestId('chat-messages')

    // Setup: at bottom; user has not scrolled up
    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    await act(() => { vi.advanceTimersByTime(50) })

    // New message arrives — should snap to bottom (user is at bottom, so no
    // disruption).
    const moreMessages = makeMessages(4)
    rerender(<ChatView messages={moreMessages} isStreaming={false} />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(1000)
    vi.useRealTimers()
  })

  // #5954 — behavior guard: the streaming RAF keeps re-pinning to the growing
  // bottom, and an at-bottom self-induced scroll does not surface the
  // scroll-to-bottom button. NOTE: this is a happy-path guard, not a regression
  // test for the deferred-flag-clear fix specifically — the exact
  // synchronous-vs-next-frame `programmaticScrollRef` timing depends on the
  // browser's async scroll-event dispatch ordering, which jsdom doesn't model,
  // so it would also pass on the pre-fix code. The suppression fix is verified
  // by reasoning + on-device confirmation (#5954 stays open for the live check).
  it('keeps following the bottom while streaming as content grows (#5954)', async () => {
    vi.useFakeTimers()
    render(<ChatView messages={makeMessages(3)} isStreaming />)
    const container = screen.getByTestId('chat-messages')
    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 0, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })

    // Streaming RAF pins to the current bottom.
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(1000)

    // Content grows (a stream_delta) — the RAF re-pins to the NEW bottom.
    Object.defineProperty(container, 'scrollHeight', { value: 1500, configurable: true })
    // #7405 — the pin follows a content change, so the growth arrives the way a
    // stream_delta does: a DOM mutation inside the list.
    container.appendChild(document.createTextNode('x'))
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(container.scrollTop).toBe(1500)

    // The self-induced scroll event (flag still held) must NOT surface the
    // scroll-to-bottom button — i.e. it isn't misread as a user scroll-up.
    await act(() => { fireEvent.scroll(container) })
    expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
    vi.useRealTimers()
  })

  // #7399 — scrolling up DURING a live stream.
  //
  // The streaming re-pin runs every frame, so two things are true for the whole
  // duration of a stream: `programmaticScrollRef` is continuously held, and the
  // view is back at the bottom before the user's next gesture. A trackpad flick
  // moves ~10-40px per frame, well inside `SCROLL_THRESHOLD` (100px), so the
  // scroll event the gesture produces reads `atBottom === true` AND
  // `programmaticScrollRef === true` — and `handleScroll` discards it as
  // self-induced. The user can never accumulate enough upward movement in a
  // single frame to escape the threshold, which is the reported "I can't scroll
  // up, it's forcing me to the bottom".
  //
  // The fix reads intent from the GESTURE (wheel / touchmove / key), which is
  // unambiguously the user regardless of where the scroll lands.
  //
  // Prove-it-red shape: every case below streams (`isStreaming`) AND lets frames
  // tick between gesture steps. A scroll-up while idle passes on the pre-fix
  // code and proves nothing.
  // #8514 — the pin's own scroll event is dispatched after the write, and the
  // list can grow again in between (the live thinking window appears: one step
  // above SCROLL_THRESHOLD). That self-induced event must not be read as the
  // reader leaving the bottom.
  it('a pinned reader stays pinned when the list grows by more than the threshold before the pin\'s scroll event (#8514)', async () => {
    vi.useFakeTimers()
    render(<ChatView messages={makeMessages(3)} isStreaming />)
    const container = screen.getByTestId('chat-messages')
    let height = 1000
    let top = 0
    const viewport = 400
    Object.defineProperty(container, 'scrollHeight', { get: () => height, configurable: true })
    Object.defineProperty(container, 'clientHeight', { get: () => viewport, configurable: true })
    Object.defineProperty(container, 'scrollTop', {
      get: () => top,
      set: (v: number) => { top = Math.max(0, Math.min(v, height - viewport)) },
      configurable: true,
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(top).toBe(600)

    await act(async () => {
      // A row grows and the pin writes (its scroll event is still pending)...
      height += 20
      container.appendChild(document.createTextNode('x'))
      await vi.advanceTimersByTimeAsync(17)
      expect(top).toBe(height - viewport)
      // ...then the window appears (~113px) before that event is dispatched.
      height += 113
      container.appendChild(document.createTextNode('y'))
      fireEvent.scroll(container)
    })
    expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(top).toBe(height - viewport)
    vi.useRealTimers()
  })

  describe('user scroll-up during a live stream (#7399)', () => {
    // A scroll shim that CLAMPS scrollTop to `scrollHeight - clientHeight` the
    // way a real element does. The older tests here write an unclamped
    // scrollTop, which makes `scrollHeight - scrollTop - clientHeight` land far
    // below zero and hides the threshold arithmetic this bug lives in.
    //
    // #7405 — the pin is now driven by content change, not by a per-frame loop,
    // so a shim that grows `scrollHeight` with NO accompanying DOM change would
    // model something a real browser never does (content cannot get taller
    // without the DOM changing or a box resizing). `grow` therefore does what a
    // stream_delta does — appends to the last row — and `growSilently` models a
    // height change with no mutation (an image decoding, a font swap), which a
    // test then delivers through the signal under test (a ResizeObserver
    // callback, a `load` event).
    function installScroller(el: HTMLElement, contentHeight: number, viewport: number) {
      let height = contentHeight
      let top = 0
      let writes = 0
      const clamp = (v: number) => Math.max(0, Math.min(v, height - viewport))
      Object.defineProperty(el, 'scrollHeight', { get: () => height, configurable: true })
      Object.defineProperty(el, 'clientHeight', { get: () => viewport, configurable: true })
      Object.defineProperty(el, 'scrollTop', {
        get: () => top,
        set: (v: number) => { writes++; top = clamp(v) },
        configurable: true,
      })
      return {
        get bottom() { return height - viewport },
        get top() { return top },
        /** How many times the component assigned `scrollTop` (the user's `drag` does not count). */
        get writes() { return writes },
        /** A stream_delta lands: the content gets taller AND the DOM changes. */
        grow(by: number) {
          height += by
          const rows = el.querySelectorAll('.msg')
          ;(rows[rows.length - 1] ?? el).appendChild(document.createTextNode('x'))
        },
        /** The content gets taller with no DOM mutation at all. */
        growSilently(by: number) { height += by },
        /** The user's input device moves the viewport, then the frame ticks. */
        drag(by: number) { top = clamp(top + by) },
      }
    }

    function renderStreaming() {
      render(<ChatView messages={makeMessages(3)} isStreaming />)
      const container = screen.getByTestId('chat-messages')
      const scroller = installScroller(container, 4000, 400)
      return { container, scroller }
    }

    /**
     * One frame of a real upward trackpad flick: the device moves the viewport
     * up by `pixels`, the wheel event fires, the browser's scroll step
     * dispatches the scroll event, and then the frame's RAF callbacks run.
     */
    async function wheelUpOneFrame(container: HTMLElement, scroller: ReturnType<typeof installScroller>, pixels: number) {
      await act(() => {
        scroller.drag(-pixels)
        fireEvent.wheel(container, { deltaY: -pixels })
        fireEvent.scroll(container)
        vi.advanceTimersByTime(20)
      })
    }

    it('holds the reader in place for the rest of the stream after a wheel-up (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()

      // The stream is live and pinning every frame.
      await act(() => { vi.advanceTimersByTime(50) })
      expect(container.scrollTop).toBe(scroller.bottom)

      // A trackpad flick: ten frames at 40px, each one well inside the 100px
      // at-bottom threshold. Pre-fix the RAF re-pins after every step, so the
      // user makes exactly zero progress.
      const start = scroller.bottom
      for (let i = 0; i < 10; i++) await wheelUpOneFrame(container, scroller, 40)
      expect(container.scrollTop).toBe(start - 400)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

      // The turn keeps streaming for another few seconds — the reader stays put
      // (the issue's "not just for one frame" control).
      await act(async () => { scroller.grow(1200); await vi.advanceTimersByTimeAsync(1000) })
      await act(async () => { scroller.grow(1200); await vi.advanceTimersByTimeAsync(1000) })
      expect(container.scrollTop).toBe(start - 400)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
      vi.useRealTimers()
    })

    it('holds the reader in place after a touch drag downward (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })
      const start = scroller.bottom

      // A finger dragging DOWN scrolls the content UP toward history.
      await act(() => { fireEvent.touchStart(container, { touches: [{ clientX: 0, clientY: 100 }] }) })
      for (let i = 1; i <= 5; i++) {
        await act(() => {
          scroller.drag(-40)
          fireEvent.touchMove(container, { touches: [{ clientX: 0, clientY: 100 + i * 40 }] })
          fireEvent.scroll(container)
          vi.advanceTimersByTime(20)
        })
      }
      expect(container.scrollTop).toBe(start - 200)

      await act(async () => { scroller.grow(1200); await vi.advanceTimersByTimeAsync(1000) })
      expect(container.scrollTop).toBe(start - 200)
      vi.useRealTimers()
    })

    // Two things about the key cases, both learned the hard way.
    //
    // (1) The keydown is dispatched from a FOCUSED DESCENDANT, not from the
    // container — a reader who has clicked something inside the list (a row's
    // copy button, an expandable tool row): focus is then inside the scroller,
    // the browser scrolls the nearest scrollable ancestor — this container —
    // and the keydown bubbles to the handler. That is the case this covers.
    // #7406 made the scroller itself focusable too (`tabIndex={0}`, so a
    // keydown can also target the container directly, with focus on `body`
    // beforehand reachable by Tab) — see the "#7406" describe below for that
    // sibling path; it is deliberately a separate case rather than folded in
    // here, since #7404's fix and #7406's reachability fix landed separately
    // and each has its own regression coverage.
    //
    // (2) No `scroll` event is fired. A page-sized jump lands well outside
    // SCROLL_THRESHOLD, so one would let the POSITION path set `userScrolledUp`
    // and the test would pass with the key handler unwired entirely (it did,
    // until the mutation run caught it). In the browser that path is unreachable
    // anyway: the next frame re-pins before the event is dispatched, so the
    // event reports the bottom. The key press is the only evidence the fix is
    // allowed to use, so it is the only one supplied.
    for (const key of ['ArrowUp', 'PageUp', 'Home']) {
      it(`holds the reader in place after a ${key} key from a focused row control (#7399)`, async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const start = scroller.bottom

        const [rowControl] = screen.getAllByTestId('msg-copy-button')
        if (!rowControl) throw new Error('expected a finished response bubble to render a copy button')
        expect(container.contains(rowControl)).toBe(true)
        await act(() => { rowControl.focus() })
        expect(document.activeElement).toBe(rowControl)

        await act(() => {
          scroller.drag(-360)
          fireEvent.keyDown(rowControl, { key })
          vi.advanceTimersByTime(20)
        })
        expect(container.scrollTop).toBe(start - 360)

        await act(async () => { scroller.grow(1200); await vi.advanceTimersByTimeAsync(1000) })
        expect(container.scrollTop).toBe(start - 360)
        vi.useRealTimers()
      })
    }

    // #7406 — the SAME key-intent path, now reachable from the state #7404
    // could not cover: focus on the container itself (the common case — a
    // reader who Tabbed to the scroller, or clicked its own background, never
    // a descendant). Before #7406 this was unreachable: `.chat-messages` had no
    // `tabIndex`, `container.focus()` was a no-op, and the keydown would have
    // targeted `document.body` instead — reaching neither the browser's native
    // scroll-the-focused-element behaviour nor this handler.
    for (const key of ['ArrowUp', 'PageUp', 'Home']) {
      it(`holds the reader in place after a ${key} key with the container itself focused (#7406)`, async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const start = scroller.bottom

        await act(() => { container.focus() })
        expect(document.activeElement).toBe(container)

        await act(() => {
          scroller.drag(-360)
          fireEvent.keyDown(container, { key })
          vi.advanceTimersByTime(20)
        })
        expect(container.scrollTop).toBe(start - 360)

        await act(async () => { scroller.grow(1200); await vi.advanceTimersByTimeAsync(1000) })
        expect(container.scrollTop).toBe(start - 360)
        vi.useRealTimers()
      })
    }

    // Leaving the follow and resuming it cannot use the SAME threshold. A 40px
    // nudge sits inside the 100px "still following" band, so the next scroll
    // event to arrive with the programmatic flag clear would classify the
    // reader as at-bottom and hand them straight back to the re-pin loop — the
    // original bug at small scale, and they could never accumulate past the
    // band. Resuming therefore requires actually reaching the bottom.
    it('does not hand a small scroll-up back to the re-pin loop (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })
      const start = scroller.bottom

      await act(() => {
        scroller.drag(-40)
        fireEvent.wheel(container, { deltaY: -40 })
        vi.advanceTimersByTime(20)
      })
      // A later frame's scroll event, by which time the programmatic flag the
      // last pin held has long since cleared.
      await act(() => { vi.advanceTimersByTime(50) })
      await act(() => { fireEvent.scroll(container); vi.advanceTimersByTime(50) })
      expect(container.scrollTop).toBe(start - 40)

      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(200) })
      expect(container.scrollTop).toBe(start - 40)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
      vi.useRealTimers()
    })

    // Reaching the bottom again DOES resume the follow — the hysteresis above
    // must not strand a reader who scrolls back down by hand.
    it('resumes following when the reader scrolls back to the bottom (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      for (let i = 0; i < 10; i++) await wheelUpOneFrame(container, scroller, 40)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

      await act(() => {
        scroller.drag(400)
        fireEvent.wheel(container, { deltaY: 400 })
        fireEvent.scroll(container)
        vi.advanceTimersByTime(50)
      })
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(200) })
      expect(container.scrollTop).toBe(scroller.bottom)
      vi.useRealTimers()
    })

    // A native scrollbar-thumb drag emits no wheel/touch/key event at all, so
    // the gesture handlers cannot see it — the pin has to yield to a held
    // pointer instead. Without that, each 40px of drag is re-pinned before the
    // next one lands and the drag never accumulates past SCROLL_THRESHOLD.
    it('lets a scrollbar-thumb drag accumulate past the at-bottom threshold (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })
      const start = scroller.bottom

      await act(() => { fireEvent.pointerDown(container) })
      // Four 40px steps: the first three land inside the 100px threshold and are
      // correctly read as still-at-bottom; the fourth crosses it.
      for (let i = 0; i < 4; i++) {
        await act(() => {
          scroller.drag(-40)
          fireEvent.scroll(container)
          vi.advanceTimersByTime(20)
        })
      }
      expect(container.scrollTop).toBe(start - 160)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

      // Releasing the thumb must not snap the reader back down.
      await act(() => { fireEvent.pointerUp(window) })
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(500) })
      expect(container.scrollTop).toBe(start - 160)
      vi.useRealTimers()
    })


    // ---- review findings (#7404) -----------------------------------------
    //
    // Every case below is a way the ORIGINAL bug re-entered through a gesture
    // the first cut did not model, or a way the fix broke the follow it
    // promised to preserve. Each was reproduced before it was fixed.

    // C1 — a slow drag delivers ~3px per `touchmove` on a 120Hz panel. A
    // per-event slop rejected every one of them, so 180px of real finger travel
    // moved nothing and the reader stayed pinned for the whole gesture: #7399
    // verbatim, on touch.
    it('a slow touch drag stops the follow even though no single move clears the slop (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })
      const start = scroller.bottom

      await act(() => { fireEvent.touchStart(container, { touches: [{ clientX: 0, clientY: 100 }] }) })
      for (let i = 1; i <= 60; i++) {
        await act(() => {
          scroller.drag(-3)
          fireEvent.touchMove(container, { touches: [{ clientX: 0, clientY: 100 + i * 3 }] })
          vi.advanceTimersByTime(8)
        })
      }
      expect(container.scrollTop).toBe(start - 180)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(500) })
      expect(container.scrollTop).toBe(start - 180)
      vi.useRealTimers()
    })

    // T1 — the negative control the slop exists for, and which nothing covered:
    // a finger resting on the list wobbles a few px either way and must never
    // register. Without the reversal reset, an accumulator would let it creep.
    it('a resting finger wobbling within the slop does not stop the follow (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      await act(() => { fireEvent.touchStart(container, { touches: [{ clientX: 0, clientY: 200 }] }) })
      for (let i = 0; i < 40; i++) {
        await act(() => {
          scroller.grow(20)
          fireEvent.touchMove(container, { touches: [{ clientX: 0, clientY: 200 + (i % 2 === 0 ? 3 : 0) }] })
          vi.advanceTimersByTime(8)
        })
      }
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      vi.useRealTimers()
    })

    // C2 — `.chat-messages` contains its own scrollers: `.question-prompt--multi`
    // and ToolGroup's result `<pre>`. A wheel inside one moves THAT element, not
    // the list, but still bubbles here. Reading it as list intent killed the
    // follow while the list had not moved — and `overscroll-behavior: contain`
    // means no outer scroll event ever arrives to correct it. Worst in #4652's
    // own scenario: reading an AskUserQuestion form mid-stream.
    function renderWithNestedScroller() {
      render(
        <ChatView
          messages={makeMessages(3)}
          isStreaming
          renderMessage={(m) => (m.id === 'msg-1'
            ? <div data-testid="nested-scroller" style={{ overflowY: 'auto', maxHeight: 100 }}>nested</div>
            : undefined)}
        />,
      )
      const container = screen.getByTestId('chat-messages')
      const scroller = installScroller(container, 4000, 400)
      const nested = screen.getByTestId('nested-scroller')
      Object.defineProperty(nested, 'scrollHeight', { value: 600, configurable: true })
      Object.defineProperty(nested, 'clientHeight', { value: 100, configurable: true })
      Object.defineProperty(nested, 'scrollTop', { value: 300, writable: true, configurable: true })
      return { container, scroller, nested }
    }

    it('a wheel inside a nested scroller does not stop the outer follow (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller, nested } = renderWithNestedScroller()
      await act(() => { vi.advanceTimersByTime(50) })

      // The nested scroller has room above (scrollTop 300), so it consumes the
      // gesture — the outer list never moves.
      for (let i = 0; i < 5; i++) {
        await act(() => { fireEvent.wheel(nested, { deltaY: -40 }); vi.advanceTimersByTime(20) })
      }
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      vi.useRealTimers()
    })

    // ...and the other half of that guard: once the nested scroller is at its
    // own top it has nothing left to consume, so the gesture belongs to the list
    // again. A blanket "is there a scroller in the path" check would swallow it.
    it('a wheel inside a nested scroller already at its top DOES stop the follow (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller, nested } = renderWithNestedScroller()
      await act(() => { vi.advanceTimersByTime(50) })
      const start = scroller.bottom
      nested.scrollTop = 0

      await act(() => {
        scroller.drag(-40)
        fireEvent.wheel(nested, { deltaY: -40 })
        vi.advanceTimersByTime(20)
      })
      expect(container.scrollTop).toBe(start - 40)
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(start - 40)
      vi.useRealTimers()
    })

    // C3 — a conversation too short to scroll. The wheel moves nothing, but
    // latching the flag killed the follow for the rest of the session with no
    // scroll event able to clear it. Pre-fix this gesture was a plain no-op, so
    // that would be a regression the fix invented.
    it('a wheel on a list too short to scroll does not stop the follow (#7399)', async () => {
      vi.useFakeTimers()
      render(<ChatView messages={makeMessages(3)} isStreaming />)
      const container = screen.getByTestId('chat-messages')
      const scroller = installScroller(container, 200, 400)
      await act(() => { vi.advanceTimersByTime(50) })

      for (let i = 0; i < 5; i++) {
        await act(() => { fireEvent.wheel(container, { deltaY: -40 }); vi.advanceTimersByTime(20) })
      }
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()

      // The assistant now streams a long answer — the tail must still be followed.
      await act(async () => { scroller.grow(4000); await vi.advanceTimersByTimeAsync(200) })
      expect(container.scrollTop).toBe(scroller.bottom)
      vi.useRealTimers()
    })

    // C4 — the pin pause must not be able to latch. A `pointerdown` whose
    // `pointerup` never arrives (a context menu running a nested event loop, a
    // release outside the window) would otherwise freeze the view silently:
    // `userScrolledUp` stays false, so not even the scroll-to-bottom button
    // appears. The release listeners cover the ordinary endings; the timeout
    // covers the ones nobody enumerated.
    it('a pointerdown with no pointerup cannot pause the pin forever (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      await act(() => { fireEvent.pointerDown(container) })
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(500) })
      // Paused, as designed, while the pointer is (as far as we know) held.
      expect(container.scrollTop).not.toBe(scroller.bottom)

      // No pointerup ever arrives. The pause still has to end.
      await act(() => { vi.advanceTimersByTime(11_000) })
      await act(async () => { scroller.grow(200); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      vi.useRealTimers()
    })

    // T2 — the load-bearing release test. The thumb-drag case above crosses
    // SCROLL_THRESHOLD, so `userScrolledUp` is true and the loop is dead
    // whatever the release does; a mutant that no-oped the release listener
    // survived it. Here the drag stays INSIDE the band, so the follow is only
    // paused — and resuming it on release is the whole contract.
    for (const [label, fire] of [
      ['pointerup', () => fireEvent.pointerUp(window)],
      ['pointercancel', () => fireEvent.pointerCancel(window)],
      ['mouseup', () => fireEvent.mouseUp(window)],
    ] as const) {
      it(`${label} resumes the pin after a sub-threshold pointer drag (#7399)`, async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })

        await act(() => { fireEvent.pointerDown(container) })
        await act(() => {
          scroller.drag(-40)
          fireEvent.scroll(container)
          vi.advanceTimersByTime(20)
        })
        // Inside the 100px band, so the reader is NOT classified as scrolled up —
        // the pin is merely paused.
        expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
        expect(container.scrollTop).toBe(scroller.bottom - 40)

        await act(() => { fire() })
        await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
        expect(container.scrollTop).toBe(scroller.bottom)
        vi.useRealTimers()
      })
    }

    // S1 — the resume window cannot be position-only. A reader who scrolls hard
    // to the bottom lands there, but the stream appends before the handler runs,
    // so the position reports "30px short of a bottom that moved" and they are
    // stranded for the rest of the turn with no further event coming.
    it('resumes the follow when a tail-ward gesture lands short of a bottom that moved (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      for (let i = 0; i < 10; i++) await wheelUpOneFrame(container, scroller, 40)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

      // The reader wheels hard back to the tail and lands on the bottom — but a
      // stream_delta commits 30px of new content before the handler runs.
      await act(() => {
        scroller.drag(1000)
        fireEvent.wheel(container, { deltaY: 1000 })
        scroller.grow(30)
        fireEvent.scroll(container)
        vi.advanceTimersByTime(50)
      })
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(200) })
      expect(container.scrollTop).toBe(scroller.bottom)
      vi.useRealTimers()
    })

    // ...and the intent must not override the position wholesale: a tail-ward
    // gesture that leaves the reader far from the bottom is still not following.
    it('a tail-ward gesture far from the bottom does not resume the follow (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      for (let i = 0; i < 20; i++) await wheelUpOneFrame(container, scroller, 40)
      const parked = container.scrollTop

      await act(() => {
        scroller.drag(100)
        fireEvent.wheel(container, { deltaY: 100 })
        fireEvent.scroll(container)
        vi.advanceTimersByTime(50)
      })
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(200) })
      expect(container.scrollTop).toBe(parked + 100)
      vi.useRealTimers()
    })

    // The key path only counts keys that did not come from a text field inside
    // the list — arrow-key caret movement in an inline input is not a scroll.
    it('an ArrowUp inside a row text field does not stop the follow (#7399)', async () => {
      vi.useFakeTimers()
      render(
        <ChatView
          messages={makeMessages(3)}
          isStreaming
          renderMessage={(m) => (m.id === 'msg-1' ? <input data-testid="row-input" /> : undefined)}
        />,
      )
      const container = screen.getByTestId('chat-messages')
      const scroller = installScroller(container, 4000, 400)
      await act(() => { vi.advanceTimersByTime(50) })

      await act(() => { fireEvent.keyDown(screen.getByTestId('row-input'), { key: 'ArrowUp' }) })
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      vi.useRealTimers()
    })

    // Positive control #1 (#4652 / #5954): with no gesture, a stream must keep
    // the tail in view. This is what the per-frame pin exists for and the fix
    // must not weaken it.
    it('still follows the tail while streaming when the user does not scroll (#4652)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })
      expect(container.scrollTop).toBe(scroller.bottom)

      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      // The pin's own write is what fires a scroll event (growing content does
      // not move scrollTop, so it fires none) — and that event must still be
      // recognised as self-induced rather than surfacing the button.
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(20) })
      await act(() => { fireEvent.scroll(container); vi.advanceTimersByTime(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      vi.useRealTimers()
    })

    // Positive control #2: a DOWNWARD gesture is not a scroll-up. Wheeling down
    // while already pinned must not stop the follow — otherwise any inertial
    // tail-ward event would kill streaming auto-scroll.
    it('a wheel-DOWN gesture does not stop the follow (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      // Wheeling down at the bottom moves nothing, so it fires NO scroll event —
      // and that is what makes this control load-bearing: if the wheel handler
      // ignored the sign, the follow would stop here and the growing tail would
      // be left behind, with no scroll event to re-clear the flag.
      for (let i = 0; i < 5; i++) {
        await act(() => {
          scroller.grow(200)
          fireEvent.wheel(container, { deltaY: 40 })
          vi.advanceTimersByTime(20)
        })
      }
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      vi.useRealTimers()
    })

    // The touch mirror of the control above: a finger dragging UP (toward the
    // tail) is not a scroll-up, so it must not stop the follow.
    it('a touch drag upward does not stop the follow (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      await act(() => { fireEvent.touchStart(container, { touches: [{ clientX: 0, clientY: 400 }] }) })
      for (let i = 1; i <= 5; i++) {
        await act(() => {
          scroller.grow(200)
          fireEvent.touchMove(container, { touches: [{ clientX: 0, clientY: 400 - i * 40 }] })
          vi.advanceTimersByTime(20)
        })
      }
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      vi.useRealTimers()
    })

    // Positive control #3 (#5780 / #5957): an explicit user action (send,
    // approve, answer) bumps `scrollToBottomSignal` and must snap back to the
    // bottom AND resume following, even after a mid-stream scroll-up.
    it('scrollToBottomSignal still overrides a mid-stream scroll-up and resumes following (#5780)', async () => {
      vi.useFakeTimers()
      const { rerender } = render(<ChatView messages={makeMessages(3)} isStreaming scrollToBottomSignal={0} />)
      const container = screen.getByTestId('chat-messages')
      const scroller = installScroller(container, 4000, 400)
      await act(() => { vi.advanceTimersByTime(50) })

      for (let i = 0; i < 5; i++) await wheelUpOneFrame(container, scroller, 40)
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

      rerender(<ChatView messages={makeMessages(3)} isStreaming scrollToBottomSignal={1} />)
      await act(() => { vi.advanceTimersByTime(50) })
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()

      // ...and the follow is live again for the remainder of the turn.
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      vi.useRealTimers()
    })

    // A gesture must only mean "stop following" while the user is reading
    // history — the scroll-to-bottom button is the way back, and clicking it
    // has to re-arm the follow even though the wheel handler ran moments ago.
    it('the scroll-to-bottom button re-arms the follow after a wheel-up (#7399)', async () => {
      vi.useFakeTimers()
      const { container, scroller } = renderStreaming()
      await act(() => { vi.advanceTimersByTime(50) })

      for (let i = 0; i < 5; i++) await wheelUpOneFrame(container, scroller, 40)
      await act(() => { fireEvent.click(screen.getByTestId('scroll-to-bottom')) })
      await act(async () => { scroller.grow(2000); await vi.advanceTimersByTimeAsync(100) })
      expect(container.scrollTop).toBe(scroller.bottom)
      expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
      vi.useRealTimers()
    })

    // ---- #7405 — the pin is driven by content change, not by every frame ----
    //
    // The old driver re-armed `requestAnimationFrame` for the whole stream:
    // ~3600 `scrollTop = scrollHeight` writes a minute, nearly all of them
    // writing the value already there. These cases count the writes the
    // component makes, so they fail for the cost, not just for the behaviour —
    // which the positive controls above already pin down.
    describe('the pin follows content change, not the frame clock (#7405)', () => {
      type ROEntry = { el: Element; cb: ResizeObserverCallback; ro: MockRO }
      let observed: ROEntry[]
      let unobserved: { el: Element; ro: MockRO }[]
      let disconnected: number
      class MockRO {
        cb: ResizeObserverCallback
        live = true
        constructor(cb: ResizeObserverCallback) { this.cb = cb }
        observe(el: Element) { observed.push({ el, cb: this.cb, ro: this }) }
        unobserve(el: Element) { unobserved.push({ el, ro: this }) }
        disconnect() { disconnected++; this.live = false }
      }
      const g = globalThis as unknown as { ResizeObserver: typeof ResizeObserver }
      let origRO: typeof ResizeObserver
      beforeEach(() => {
        observed = []
        unobserved = []
        disconnected = 0
        origRO = g.ResizeObserver
        g.ResizeObserver = MockRO as unknown as typeof ResizeObserver
      })
      afterEach(() => { g.ResizeObserver = origRO })

      /**
       * The pin's row-height observer: ONE ResizeObserver watching the list's
       * children. (`MeasuredRow` keeps a one-target observer per row for the
       * height cache; the pin's is the instance with many targets.)
       */
      const pinObserver = (container: HTMLElement) => {
        const byRo = new Map<MockRO, ROEntry[]>()
        for (const o of observed) byRo.set(o.ro, [...(byRo.get(o.ro) ?? []), o])
        const many = [...byRo.values()].filter(g => g.length > 1 && g.every(o => o.el.parentElement === container))
        return many[0]?.[0]
      }
      const fireRO = async (entry: ROEntry) => {
        // A real observer that was disconnected never calls back.
        if (!entry.ro.live) return
        await act(async () => { entry.cb([], entry.ro as unknown as ResizeObserver) })
      }

      it('makes no scrollTop write while the content is not changing', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        expect(container.scrollTop).toBe(scroller.bottom)
        const settled = scroller.writes
        // A thinking pause: five seconds of stream with nothing arriving. The
        // per-frame loop wrote ~300 times here.
        await act(() => { vi.advanceTimersByTime(5000) })
        expect(scroller.writes).toBe(settled)
        vi.useRealTimers()
      })

      it('writes at most once per content change, and none when already at the bottom', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const settled = scroller.writes

        // Ten deltas, each followed by a second of quiet: one write apiece.
        for (let i = 0; i < 10; i++) {
          await act(async () => { scroller.grow(120); await vi.advanceTimersByTimeAsync(1000) })
          expect(container.scrollTop).toBe(scroller.bottom)
        }
        expect(scroller.writes - settled).toBe(10)

        // A mutation that does not make the list taller has nowhere to scroll to.
        const before = scroller.writes
        await act(async () => {
          container.appendChild(document.createTextNode('same height'))
          await vi.advanceTimersByTimeAsync(1000)
        })
        expect(scroller.writes).toBe(before)
        vi.useRealTimers()
      })

      it('coalesces a burst of mutations inside one frame into one write and one queued frame', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const settled = scroller.writes
        const raf = vi.spyOn(window, 'requestAnimationFrame')
        // Twenty-five mutation batches inside one frame (a microtask checkpoint
        // between each, so the observer really is called twenty-five times).
        await act(async () => {
          for (let i = 0; i < 25; i++) {
            scroller.grow(40)
            await Promise.resolve()
          }
        })
        const queued = raf.mock.calls.length
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        expect(container.scrollTop).toBe(scroller.bottom)
        expect(scroller.writes - settled).toBe(1)
        // One frame queued for the whole burst. (The write itself queues one more
        // to clear the programmatic-scroll flag.)
        expect(queued).toBe(1)
        raf.mockRestore()
        vi.useRealTimers()
      })

      it('follows a row that grows with no DOM mutation, via the row ResizeObserver', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const ro = pinObserver(container)
        // Every rendered row is watched, and the container itself is not what
        // the pin hangs off: its box does not change when its content grows.
        expect(ro).toBeTruthy()
        const rows = Array.from(container.children).filter(c => c.classList.contains('msg') || c.querySelector('.msg'))
        expect(rows.length).toBeGreaterThan(0)
        for (const row of rows) expect(observed.some(o => o.el === row)).toBe(true)

        scroller.growSilently(600)
        await fireRO(ro!)
        // Synchronously, inside the observer callback: this runs before paint,
        // so the tail is never a frame late.
        expect(container.scrollTop).toBe(scroller.bottom)
        vi.useRealTimers()
      })

      it('observes a row that arrives mid-stream and releases one that leaves', async () => {
        vi.useFakeTimers()
        const { rerender } = render(<ChatView messages={makeMessages(3)} isStreaming />)
        const container = screen.getByTestId('chat-messages')
        installScroller(container, 4000, 400)
        await act(async () => { await vi.advanceTimersByTimeAsync(50) })
        const pinRo = pinObserver(container)!.ro
        const first = observed.length

        rerender(<ChatView messages={makeMessages(4)} isStreaming />)
        await act(async () => { await vi.advanceTimersByTimeAsync(50) })
        const added = observed.slice(first).filter(o => o.ro === pinRo).map(o => o.el)
        expect(added.some(el => el.parentElement === container && el.textContent?.includes('Message 3'))).toBe(true)

        const gone = container.querySelector('[data-testid="msg-msg-0"]')
        expect(gone).toBeTruthy()
        rerender(<ChatView messages={makeMessages(4).slice(1)} isStreaming />)
        await act(async () => { await vi.advanceTimersByTimeAsync(50) })
        expect(unobserved.some(u => u.ro === pinRo && u.el === gone)).toBe(true)
        vi.useRealTimers()
      })

      it('follows an image that finishes loading', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const settled = scroller.writes
        scroller.growSilently(500)
        const row = container.querySelector('.msg') as HTMLElement
        // `load` does not bubble; the listener has to be a capture one.
        await act(() => { fireEvent.load(row); vi.advanceTimersByTime(50) })
        expect(container.scrollTop).toBe(scroller.bottom)
        expect(scroller.writes - settled).toBe(1)
        vi.useRealTimers()
      })

      it('does not write for a reader who scrolled up, however the content changes', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const pinRo = pinObserver(container)!.ro
        expect(pinRo.live).toBe(true)
        for (let i = 0; i < 5; i++) await wheelUpOneFrame(container, scroller, 40)
        expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
        const held = scroller.top
        const writes = scroller.writes

        await act(async () => { scroller.grow(800); await vi.advanceTimersByTimeAsync(500) })
        scroller.growSilently(800)
        await act(() => { fireEvent.load(container.querySelector('.msg') as HTMLElement); vi.advanceTimersByTime(500) })
        for (const o of observed.filter(o => o.el !== container)) await fireRO(o)
        expect(scroller.top).toBe(held)
        expect(scroller.writes).toBe(writes)
        // And the observer is gone, not merely ignored — and nothing replaced it.
        expect(pinRo.live).toBe(false)
        const targets = new Map<MockRO, number>()
        for (const o of observed) targets.set(o.ro, (targets.get(o.ro) ?? 0) + 1)
        expect([...targets].filter(([ro, n]) => ro.live && n > 1)).toHaveLength(0)
        vi.useRealTimers()
      })

      it('a gesture landing between a content change and its pin wins', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const writes = scroller.writes
        const before = scroller.top
        await act(async () => {
          scroller.grow(800) // content changed...
          // Let the MutationObserver deliver, so the pin is really scheduled
          // before the gesture lands; without this flush the wheel sets the ref
          // first and the test cannot tell a pin that re-reads it from one that
          // read it at schedule time.
          await Promise.resolve()
          scroller.drag(-40)
          fireEvent.wheel(container, { deltaY: -40 }) // ...and the reader gestures before it runs
          vi.advanceTimersByTime(100)
        })
        expect(scroller.top).toBe(before - 40)
        expect(scroller.writes).toBe(writes)
        vi.useRealTimers()
      })

      // The observer callback pins synchronously, so a gesture handled in the same
      // task is only visible through the REF — React has not re-rendered yet, and
      // the effect that would tear the observer down is still queued.
      it('a gesture handled in the same task as a row resize wins over the observer', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const ro = pinObserver(container)!
        const writes = scroller.writes
        const before = scroller.top
        await act(async () => {
          scroller.drag(-40)
          fireEvent.wheel(container, { deltaY: -40 })
          scroller.growSilently(800)
          ro.cb([], ro.ro as unknown as ResizeObserver)
        })
        expect(scroller.top).toBe(before - 40)
        expect(scroller.writes).toBe(writes)
        vi.useRealTimers()
      })

      it('a pin queued before the stream ended does not fire after it', async () => {
        vi.useFakeTimers()
        const { rerender } = render(<ChatView messages={makeMessages(3)} isStreaming />)
        const container = screen.getByTestId('chat-messages')
        const scroller = installScroller(container, 4000, 400)
        await act(async () => { await vi.advanceTimersByTimeAsync(50) })
        const writes = scroller.writes
        // A delta lands and its pin is queued (observer ran, frame not yet)...
        await act(async () => { scroller.grow(800); await Promise.resolve() })
        // ...then the stream ends before that frame.
        rerender(<ChatView messages={makeMessages(3)} isStreaming={false} />)
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        expect(scroller.writes).toBe(writes)
        vi.useRealTimers()
      })

      it('a pointer released after the stream ended does not pin', async () => {
        vi.useFakeTimers()
        const { rerender } = render(<ChatView messages={makeMessages(3)} isStreaming />)
        const container = screen.getByTestId('chat-messages')
        const scroller = installScroller(container, 4000, 400)
        await act(async () => { await vi.advanceTimersByTimeAsync(50) })
        await act(() => { fireEvent.pointerDown(container) })
        scroller.growSilently(800)
        rerender(<ChatView messages={makeMessages(3)} isStreaming={false} />)
        await act(async () => { await vi.advanceTimersByTimeAsync(50) })
        const writes = scroller.writes
        await act(() => { fireEvent.pointerUp(window) })
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        expect(scroller.writes).toBe(writes)
        vi.useRealTimers()
      })

      it('stops pinning, and releases its observers, when the stream ends', async () => {
        vi.useFakeTimers()
        const { rerender } = render(<ChatView messages={makeMessages(3)} isStreaming />)
        const container = screen.getByTestId('chat-messages')
        const scroller = installScroller(container, 4000, 400)
        await act(() => { vi.advanceTimersByTime(50) })
        const pinRo = pinObserver(container)!.ro
        expect(pinRo.live).toBe(true)

        rerender(<ChatView messages={makeMessages(3)} isStreaming={false} />)
        await act(() => { vi.advanceTimersByTime(50) })
        expect(pinRo.live).toBe(false)
        const writes = scroller.writes
        await act(async () => { scroller.grow(800); await vi.advanceTimersByTimeAsync(500) })
        scroller.growSilently(800)
        await act(() => { fireEvent.load(container.querySelector('.msg') as HTMLElement); vi.advanceTimersByTime(500) })
        for (const o of observed.filter(o => o.el !== container)) await fireRO(o)
        expect(scroller.writes).toBe(writes)
        vi.useRealTimers()
      })

      it('re-subscribes and catches up when the reader scrolls back to the bottom', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        for (let i = 0; i < 10; i++) await wheelUpOneFrame(container, scroller, 40)
        expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

        // Back to within the resume band (but not exactly at the bottom), by the
        // tail-ward gesture that asks to follow again.
        await act(() => {
          scroller.drag(scroller.bottom - scroller.top - 5)
          fireEvent.wheel(container, { deltaY: 400 })
          fireEvent.scroll(container)
          vi.advanceTimersByTime(50)
        })
        expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
        // Following again: the very next delta is pinned...
        await act(async () => { scroller.grow(300); await vi.advanceTimersByTimeAsync(100) })
        expect(container.scrollTop).toBe(scroller.bottom)
        // ...and the loop's old "pin on resume" catch-up still closes the 5px.
        vi.useRealTimers()
      })

      it('holds the pin while a pointer is down, then catches up on release without further content', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        await act(() => { fireEvent.pointerDown(container) })
        const writes = scroller.writes

        await act(async () => { scroller.grow(900); await vi.advanceTimersByTimeAsync(500) })
        expect(scroller.writes).toBe(writes)
        expect(container.scrollTop).not.toBe(scroller.bottom)

        // Nothing else arrives. The old per-frame loop caught up by itself; an
        // event-driven pin must be told to, or the tail is stranded until the
        // next delta.
        await act(() => { fireEvent.pointerUp(window); vi.advanceTimersByTime(50) })
        expect(container.scrollTop).toBe(scroller.bottom)
        vi.useRealTimers()
      })

      it('tears everything down on unmount', async () => {
        vi.useFakeTimers()
        const { container, scroller } = renderStreaming()
        await act(() => { vi.advanceTimersByTime(50) })
        const live = disconnected
        cleanup()
        expect(disconnected).toBeGreaterThan(live)
        // A mutation after unmount must not reach a dead component.
        scroller.growSilently(100)
        expect(() => container.appendChild(document.createTextNode('late'))).not.toThrow()
        await act(() => { vi.advanceTimersByTime(100) })
        vi.useRealTimers()
      })
    })
  })

  // #5954 (occlusion) — when the input area grows (multi-line textarea,
  // attachments, the activity / check-in chips appearing) the `.chat-messages`
  // viewport shrinks, which fires the container's ResizeObserver. While the user
  // is following the tail, the observer must re-pin to the bottom so the newest
  // lines stay ABOVE the input bar instead of sliding below the now-shorter
  // fold. jsdom has no ResizeObserver, so install a controllable one (the same
  // pattern as the virtualization test) and fire the container's callback by
  // hand after shrinking `clientHeight`.
  // NOTE: this positive case is tautological in isolation — `userScrolledUp`
  // defaults to false, so it would pass even if the `userScrolledUpRef` gate were
  // broken. The scrolled-up negative test directly below is the load-bearing one
  // (it proves the ref gate actually suppresses the re-pin); keep both.
  it('re-pins to the bottom when the input area grows while following (#5954)', async () => {
    type Entry = { el: HTMLElement; cb: ResizeObserverCallback }
    const observers: Entry[] = []
    class MockRO {
      cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe(el: Element) { observers.push({ el: el as HTMLElement, cb: this.cb }) }
      unobserve() {}
      disconnect() {}
    }
    const origRO = globalThis.ResizeObserver
    ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      MockRO as unknown as typeof ResizeObserver
    try {
      render(<ChatView messages={makeMessages(3)} isStreaming={false} />)
      const container = screen.getByTestId('chat-messages')
      // Following the tail: at bottom, user has not scrolled up.
      Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
      Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
      Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })

      // The input area grows → the viewport shrinks and the browser leaves the
      // tail below the new fold (scrollTop now short of the new bottom).
      container.scrollTop = 600
      Object.defineProperty(container, 'clientHeight', { value: 250, configurable: true })

      // Fire the container's ResizeObserver (the real reflow path). The observer
      // re-pins to the bottom because the user is still following.
      const containerRO = observers.find(o => o.el === container)
      expect(containerRO).toBeTruthy()
      await act(async () => { containerRO!.cb([], containerRO as unknown as ResizeObserver) })
      expect(container.scrollTop).toBe(1000)
    } finally {
      ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = origRO
    }
  })

  it('does NOT re-pin on resize when the user has scrolled up (#5954 / #4652)', async () => {
    type Entry = { el: HTMLElement; cb: ResizeObserverCallback }
    const observers: Entry[] = []
    class MockRO {
      cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe(el: Element) { observers.push({ el: el as HTMLElement, cb: this.cb }) }
      unobserve() {}
      disconnect() {}
    }
    const origRO = globalThis.ResizeObserver
    ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      MockRO as unknown as typeof ResizeObserver
    try {
      render(<ChatView messages={makeMessages(3)} isStreaming={false} />)
      const container = screen.getByTestId('chat-messages')
      await act(async () => { await new Promise(r => setTimeout(r, 50)) }) // #8514: let the mount pin's frame pass
      Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
      Object.defineProperty(container, 'scrollTop', { value: 100, writable: true, configurable: true })
      Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
      // User deliberately scrolled up to read history.
      await act(async () => { fireEvent.scroll(container) })
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

      // The input area grows; the observer must leave the reading position alone.
      Object.defineProperty(container, 'clientHeight', { value: 250, configurable: true })
      const containerRO = observers.find(o => o.el === container)
      expect(containerRO).toBeTruthy()
      await act(async () => { containerRO!.cb([], containerRO as unknown as ResizeObserver) })
      expect(container.scrollTop).toBe(100)
    } finally {
      ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = origRO
    }
  })

  it('snaps to bottom when scrollToBottomSignal bumps, even if scrolled up (#5780)', async () => {
    vi.useFakeTimers()
    const messages = makeMessages(3)
    const { rerender } = render(
      <ChatView messages={messages} isStreaming={false} scrollToBottomSignal={0} />,
    )
    const container = screen.getByTestId('chat-messages')

    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    await act(() => { vi.advanceTimersByTime(50) })

    // User scrolls up to read history — the scroll-to-bottom button appears
    // and the count-change auto-follow would now leave them in place.
    container.scrollTop = 100
    await act(() => { fireEvent.scroll(container) })
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

    // User sends a message: the parent bumps the signal. Even though they were
    // scrolled up, the explicit action snaps the view back to the bottom and
    // clears the scrolled-up flag (button disappears).
    rerender(<ChatView messages={makeMessages(4)} isStreaming={false} scrollToBottomSignal={1} />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(1000)
    expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
    vi.useRealTimers()
  })

  it('does not scroll on the initial scrollToBottomSignal value (#5780)', async () => {
    vi.useFakeTimers()
    const messages = makeMessages(3)
    render(<ChatView messages={messages} isStreaming={false} scrollToBottomSignal={7} />)
    const container = screen.getByTestId('chat-messages')

    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    await act(() => { vi.advanceTimersByTime(50) })

    // Scroll up; the initial signal value must NOT pull the view back down
    // (only a genuine change to the nonce triggers the jump).
    container.scrollTop = 100
    await act(() => { fireEvent.scroll(container) })
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(100)
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('does not snap to bottom when scrollToBottomSignal is unchanged across a rerender (#5786)', async () => {
    // After the #5786 DRY refactor the signal effect routes through the shared
    // scrollToBottomNow() helper. This guards the lastScrollSignalRef compare on
    // a *live* rerender (distinct from the initial-value test): a prop churn that
    // re-renders ChatView without bumping the nonce must NOT force-scroll a user
    // who has scrolled up to read history.
    vi.useFakeTimers()
    const messages = makeMessages(3)
    const { rerender } = render(
      <ChatView messages={messages} isStreaming={false} scrollToBottomSignal={2} />,
    )
    const container = screen.getByTestId('chat-messages')

    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    await act(() => { vi.advanceTimersByTime(50) })

    // User scrolls up to read history.
    container.scrollTop = 100
    await act(() => { fireEvent.scroll(container) })
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

    // Rerender with the SAME signal value (a no-op prop churn, e.g. a new
    // renderMessage identity). The view must stay put.
    rerender(<ChatView messages={messages} isStreaming={false} scrollToBottomSignal={2} />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(100)
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('snaps to bottom via the shared helper when scrollToBottomSignal bumps after refactor (#5786)', async () => {
    // Companion to the #5780 bump test: confirms the extracted scrollToBottomNow()
    // path still snaps to bottom (programmaticScrollRef + scrollTop = scrollHeight
    // + RAF reset) when the nonce changes across two distinct, non-initial values.
    vi.useFakeTimers()
    const messages = makeMessages(3)
    const { rerender } = render(
      <ChatView messages={messages} isStreaming={false} scrollToBottomSignal={5} />,
    )
    const container = screen.getByTestId('chat-messages')

    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    await act(() => { vi.advanceTimersByTime(50) })

    container.scrollTop = 100
    await act(() => { fireEvent.scroll(container) })
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

    // Approve/answer-style bump (the App-level wiring increments the same nonce).
    rerender(<ChatView messages={messages} isStreaming={false} scrollToBottomSignal={6} />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(1000)
    expect(screen.queryByTestId('scroll-to-bottom')).not.toBeInTheDocument()
    vi.useRealTimers()
  })

  it('preserves scrolled-up position when streaming ends mid-history-read (#4652)', async () => {
    // Repro for the AskUserQuestion scenario: streaming flips to false
    // when the question arrives. Previously, the streaming-end effect
    // unconditionally reset `userScrolledUp` to false — snapping the
    // user back to the bottom while they were reading history.
    vi.useFakeTimers()
    const messages = makeMessages(3)
    const { rerender } = render(<ChatView messages={messages} isStreaming />)
    const container = screen.getByTestId('chat-messages')

    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    await act(() => { vi.advanceTimersByTime(50) })
    // #8514: the view sat at the bottom and the browser reported it (the stream pin
    // judges a later move against the last position it knows).
    await act(() => { fireEvent.scroll(container) })

    // User scrolls up while assistant is still streaming
    container.scrollTop = 100
    await act(() => { fireEvent.scroll(container) })
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()

    // Streaming ends (AskUserQuestion arrived); user is still scrolled up
    rerender(<ChatView messages={messages} isStreaming={false} />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(100)
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('auto-scrolls during streaming even with same message count (#1180)', async () => {
    vi.useFakeTimers()
    const messages = makeMessages(3)
    const { rerender } = render(<ChatView messages={messages} isStreaming />)
    const container = screen.getByTestId('chat-messages')

    Object.defineProperty(container, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 1000, writable: true, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })

    container.scrollTop = 500

    // Rerender with new content (same count) during streaming — SHOULD scroll via RAF loop
    const updatedMessages = makeMessages(3)
    rerender(<ChatView messages={updatedMessages} isStreaming />)
    await act(() => { vi.advanceTimersByTime(50) })
    expect(container.scrollTop).toBe(1000)
    vi.useRealTimers()
  })

  it('scrolls to the bottom on initial mount (tab-switch UX)', async () => {
    // Force the container to have overflow content so scrollTop is meaningful.
    Object.defineProperty(HTMLDivElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return 1000 },
    })
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', {
      configurable: true,
      get() { return 200 },
    })
    try {
      const messages: ChatViewMessage[] = Array.from({ length: 20 }, (_, i) => ({
        id: `m-${i}`, type: 'response', content: `msg ${i}`, timestamp: Date.now() + i,
      }))
      render(<ChatView messages={messages} isStreaming={false} />)
      const container = screen.getByTestId('chat-messages')
      // Wait one RAF tick — the mount effect uses requestAnimationFrame.
      await new Promise(resolve => requestAnimationFrame(() => resolve(null)))
      // After mount, the container should have been scrolled to scrollHeight
      // (jsdom doesn't actually paint, but our effect sets scrollTop = scrollHeight).
      expect(container.scrollTop).toBe(1000)
    } finally {
      // @ts-expect-error — restore by deleting the override
      delete HTMLDivElement.prototype.scrollHeight
      // @ts-expect-error — restore by deleting the override
      delete HTMLDivElement.prototype.clientHeight
    }
  })

  it('deduplicates messages by id', () => {
    const messages: ChatViewMessage[] = [
      { id: 'dup', type: 'response', content: 'First', timestamp: Date.now() },
      { id: 'dup', type: 'response', content: 'Duplicate', timestamp: Date.now() },
    ]
    render(<ChatView messages={messages} isStreaming={false} />)
    // Should only render first occurrence
    const items = screen.getAllByText(/First|Duplicate/)
    expect(items.length).toBe(1)
  })

  it('uses renderMessage when provided and returns a node', () => {
    const messages: ChatViewMessage[] = [
      { id: 'custom-1', type: 'response', content: 'Default', timestamp: Date.now() },
    ]
    render(
      <ChatView
        messages={messages}
        isStreaming={false}
        renderMessage={() => <span>Custom render</span>}
      />
    )
    expect(screen.getByText('Custom render')).toBeInTheDocument()
    expect(screen.queryByText('Default')).not.toBeInTheDocument()
  })

  it('falls back to default when renderMessage returns null', () => {
    const messages: ChatViewMessage[] = [
      { id: 'fallback-1', type: 'response', content: 'Fallback content', timestamp: Date.now() },
    ]
    render(
      <ChatView
        messages={messages}
        isStreaming={false}
        renderMessage={() => null}
      />
    )
    expect(screen.getByText('Fallback content')).toBeInTheDocument()
  })

  // #4398 — when the parent passes `hidden`, ChatView is memoized so a
  // stream of prop changes (new messages, fresh renderMessage callback,
  // etc.) does NOT re-render the hidden component. The first render
  // where `hidden` flips back to `false` always proceeds with the
  // latest props, so the user sees the up-to-date view immediately on
  // tab switch.
  describe('hidden memoization (#4398)', () => {
    it('skips renderMessage invocations while hidden=true on subsequent renders', () => {
      const renderMessage = vi.fn(() => null)
      const initial: ChatViewMessage[] = [
        { id: 'msg-1', type: 'response', content: 'First', timestamp: 1 },
      ]
      const { rerender } = render(
        <ChatView messages={initial} isStreaming={false} hidden renderMessage={renderMessage} />
      )
      // First mount renders once — establishes the baseline.
      expect(renderMessage).toHaveBeenCalledTimes(1)
      renderMessage.mockClear()

      // Re-render with new messages while still hidden — memo comparator
      // returns true, so renderMessage is NOT invoked.
      const updated: ChatViewMessage[] = [
        ...initial,
        { id: 'msg-2', type: 'response', content: 'Second', timestamp: 2 },
      ]
      rerender(
        <ChatView messages={updated} isStreaming={false} hidden renderMessage={renderMessage} />
      )
      expect(renderMessage).not.toHaveBeenCalled()
    })

    it('re-renders with latest props when hidden flips false', () => {
      const renderMessage = vi.fn((m: ChatViewMessage) => <span>{`custom:${m.content}`}</span>)
      const initial: ChatViewMessage[] = [
        { id: 'msg-1', type: 'response', content: 'First', timestamp: 1 },
      ]
      const { rerender } = render(
        <ChatView messages={initial} isStreaming={false} hidden renderMessage={renderMessage} />
      )
      renderMessage.mockClear()

      // Accumulate updates while hidden — none should reach the render tree.
      const updated: ChatViewMessage[] = [
        ...initial,
        { id: 'msg-2', type: 'response', content: 'Second', timestamp: 2 },
      ]
      rerender(
        <ChatView messages={updated} isStreaming={false} hidden renderMessage={renderMessage} />
      )
      expect(renderMessage).not.toHaveBeenCalled()
      expect(screen.queryByText('custom:Second')).not.toBeInTheDocument()

      // Flip hidden=false — memo lets the render through with latest props.
      rerender(
        <ChatView messages={updated} isStreaming={false} hidden={false} renderMessage={renderMessage} />
      )
      expect(renderMessage).toHaveBeenCalled()
      expect(screen.getByText('custom:Second')).toBeInTheDocument()
    })

    it('renders normally when hidden is omitted (default visible)', () => {
      const renderMessage = vi.fn(() => null)
      const initial: ChatViewMessage[] = [
        { id: 'msg-1', type: 'response', content: 'First', timestamp: 1 },
      ]
      const { rerender } = render(
        <ChatView messages={initial} isStreaming={false} renderMessage={renderMessage} />
      )
      renderMessage.mockClear()

      const updated: ChatViewMessage[] = [
        ...initial,
        { id: 'msg-2', type: 'response', content: 'Second', timestamp: 2 },
      ]
      rerender(
        <ChatView messages={updated} isStreaming={false} renderMessage={renderMessage} />
      )
      // Without `hidden`, memo comparator returns false → normal re-render.
      expect(renderMessage).toHaveBeenCalled()
    })

    it('does not skip render on the visible→hidden transition (so display:none takes effect)', () => {
      const renderMessage = vi.fn(() => null)
      const initial: ChatViewMessage[] = [
        { id: 'msg-1', type: 'response', content: 'First', timestamp: 1 },
      ]
      const { rerender } = render(
        <ChatView messages={initial} isStreaming={false} hidden={false} renderMessage={renderMessage} />
      )
      renderMessage.mockClear()

      // visible → hidden — comparator's `prev.hidden && next.hidden`
      // is false (prev.hidden=false), so this render proceeds. That
      // matters because the parent's display:none wrapper takes effect
      // in the same commit, and we want the latest props applied right
      // before we go dark.
      rerender(
        <ChatView messages={initial} isStreaming={false} hidden renderMessage={renderMessage} />
      )
      expect(renderMessage).toHaveBeenCalled()
    })
  })
})

describe('ThinkingDots', () => {
  it('renders dots', () => {
    render(<ThinkingDots />)
    expect(screen.getByTestId('thinking-dots')).toBeInTheDocument()
  })

  it('has 3 dots', () => {
    render(<ThinkingDots />)
    const dots = screen.getByTestId('thinking-dots').querySelectorAll('.thinking-dot')
    expect(dots.length).toBe(3)
  })
})

describe('daemon queue rows', () => {
  it('renders a queued daemon wake as a system item with Cancel only, alongside an editable user send (#10147)', () => {
    const onCancelQueued = vi.fn()
    const { container, rerender } = render(<ChatView
      messages={[{ id: 'uin-1', type: 'user_input', content: 'mine', timestamp: 1 }, { id: 'srv-wake', type: 'user_input', content: 'old nudge', timestamp: 2 }]}
      isStreaming={false}
      queuedIds={new Set(['srv-wake', 'uin-1'])}
      queuedMessages={[
        { clientMessageId: 'srv-wake', text: 'internal nudge', queuedAt: 2, status: 'confirmed', origin: 'daemon' },
        { clientMessageId: 'uin-1', text: 'mine', queuedAt: 1, status: 'confirmed', origin: 'user' },
      ]}
      onCancelQueued={onCancelQueued} onEditQueued={vi.fn()} queuedEditableIds={new Set(['uin-1'])}
    />)
    expect(screen.getByText('Daemon wake').closest('.msg-row-system')).not.toBeNull()
    expect(container.querySelector('[data-testid="msg-srv-wake"] .msg.user')).toBeNull()
    expect(screen.queryByTestId('msg-queued-edit-srv-wake')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('msg-queued-cancel-srv-wake'))
    expect(onCancelQueued).toHaveBeenCalledWith('srv-wake')
    expect(screen.getByTestId('msg-queued-edit-uin-1')).toBeInTheDocument()
    expect(screen.getByTestId('msg-queued-cancel-uin-1')).toBeInTheDocument()
    expect(screen.getByTestId('msg-queued-position-srv-wake')).toHaveTextContent('#1')
    expect(screen.getByTestId('msg-queued-position-uin-1')).toHaveTextContent('#2')
    expect(screen.getByTestId('msg-queued-cancel-srv-wake')).toHaveAccessibleName('Cancel daemon wake')
    const rows = () => [...container.querySelectorAll('[data-testid="msg-srv-wake"], [data-testid="msg-uin-1"]')].map((node) => node.getAttribute('data-testid'))
    expect(rows()).toEqual(['msg-srv-wake', 'msg-uin-1'])
    rerender(<ChatView messages={[{ id: 'uin-1', type: 'user_input', content: 'mine', timestamp: 1 }]} isStreaming={false}
      queuedIds={new Set(['srv-wake', 'uin-1'])} queuedMessages={[
        { clientMessageId: 'uin-1', text: 'mine', queuedAt: 1, status: 'confirmed', origin: 'user' },
        { clientMessageId: 'srv-wake', text: 'internal nudge', queuedAt: 2, status: 'confirmed', origin: 'daemon' },
      ]} />)
    expect(rows()).toEqual(['msg-uin-1', 'msg-srv-wake'])
    expect(screen.getByTestId('msg-queued-position-uin-1')).toHaveTextContent('#1')
    expect(screen.getByTestId('msg-queued-position-srv-wake')).toHaveTextContent('#2')
    rerender(<ChatView messages={[]} isStreaming={false} queuedMessages={[]} />)
    expect(screen.queryByText('Daemon wake')).not.toBeInTheDocument()
  })

})


describe('visible queue numbering (#10147)', () => {
  it('keeps a lone visible authoritative entry unnumbered despite a larger queuedIds set', () => {
    render(<ChatView messages={[
      { id: 'a', type: 'user_input', content: 'a', timestamp: 1 },
      { id: 'b', type: 'user_input', content: 'b', timestamp: 2 },
    ]} isStreaming={false} queuedIds={new Set(['a', 'b'])} queuedMessages={[
      { clientMessageId: 'b', text: 'b', queuedAt: 2, status: 'confirmed' },
    ]} />)
    expect(screen.queryByTestId('msg-queued-position-a')).not.toBeInTheDocument()
    expect(screen.queryByTestId('msg-queued-position-b')).not.toBeInTheDocument()
  })

  it('falls back to transcript order only without an authoritative queue', () => {
    render(<ChatView messages={[
      { id: 'a', type: 'user_input', content: 'a', timestamp: 1 },
      { id: 'b', type: 'user_input', content: 'b', timestamp: 2 },
    ]} isStreaming={false} queuedIds={new Set(['b', 'a'])} />)
    expect(screen.getByTestId('msg-queued-position-a')).toHaveTextContent('#1')
    expect(screen.getByTestId('msg-queued-position-b')).toHaveTextContent('#2')
  })

  it('starts at one after missing and not-sent user rows', () => {
    render(<ChatView messages={[
      { id: 'dropped', type: 'user_input', content: 'not sent', timestamp: 1, notSent: 'daemon_restarted' },
      { id: 'a', type: 'user_input', content: 'A', timestamp: 2 },
      { id: 'b', type: 'user_input', content: 'B', timestamp: 3 },
    ]} isStreaming={false} queuedIds={new Set(['missing', 'dropped', 'a', 'b'])} queuedMessages={
      ['missing', 'dropped', 'a', 'b'].map((id) => ({ clientMessageId: id, text: id, queuedAt: 1, status: 'confirmed' as const }))
    } />)
    expect(screen.getByTestId('msg-queued-position-a')).toHaveTextContent('#1')
    expect(screen.getByTestId('msg-queued-position-b')).toHaveTextContent('#2')
    expect(screen.queryByTestId('msg-queued-position-dropped')).not.toBeInTheDocument()
  })

  it('numbers daemon A then user B after the live enqueue race', async () => {
    const { handleMessageQueued } = await import('@chroxy/store-core')
    let queue = [{ clientMessageId: 'b', text: 'B', queuedAt: 1, status: 'pending' as const }] as import('@chroxy/store-core').QueuedSessionMessage[]
    for (const [clientMessageId, text, queueLength] of [['srv-a', 'A', 1], ['b', 'B', 2]] as const) {
      queue = handleMessageQueued({ clientMessageId, text, queueLength }, 's')!.applyTo(queue).queuedMessages
    }
    const { container } = render(<ChatView messages={[{ id: 'b', type: 'user_input', content: 'B', timestamp: 1 }]} isStreaming={false}
      queuedIds={new Set(['srv-a', 'b'])} queuedMessages={queue} />)
    expect([...container.querySelectorAll('[data-testid="msg-srv-a"], [data-testid="msg-b"]')].map((node) => node.getAttribute('data-testid'))).toEqual(['msg-srv-a', 'msg-b'])
    expect(screen.getByTestId('msg-queued-position-srv-a')).toHaveTextContent('#1')
    expect(screen.getByTestId('msg-queued-position-b')).toHaveTextContent('#2')
  })
})


describe('uncertain delivery note (#10324)', () => {
  it('shows the note only on the named user bubble and removes it when resolved', () => {
    const messages: ChatViewMessage[] = [
      { id: 'u1', type: 'user_input', content: 'Check the build', timestamp: 1 },
      { id: 'u2', type: 'user_input', content: 'Pending or stopped', timestamp: 2 },
      { id: 'r1', type: 'response', content: 'Reply', timestamp: 3 },
    ]
    const { rerender } = render(<ChatView messages={messages} isStreaming={false} uncertainDeliveryIds={new Set(['u1', 'r1'])} />)
    expect(screen.getByTestId('msg-delivery-uncertain-u1')).toHaveTextContent('May not have been delivered. Check for a reply before sending it again.')
    expect(screen.queryByTestId('msg-delivery-uncertain-u2')).not.toBeInTheDocument()
    expect(screen.queryByTestId('msg-delivery-uncertain-r1')).not.toBeInTheDocument()
    expect(screen.queryByTestId('msg-not-sent-restore-u1')).not.toBeInTheDocument()
    rerender(<ChatView messages={messages} isStreaming={false} uncertainDeliveryIds={new Set()} />)
    expect(screen.queryByTestId('msg-delivery-uncertain-u1')).not.toBeInTheDocument()
  })
})


for (const reason of ['turn_start_uncertain', 'connection_lost', 'admission_pending', 'stopped_before_ack', undefined]) {
  it(`renders uncertain delivery with the shared predicate (${reason})`, () => {
    const records = applyInputAcknowledgement({}, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'u',
      status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason,
    })
    render(<ChatView messages={[{ id: 'u', type: 'user_input', content: 'Check the build', timestamp: 1 }]} isStreaming={false} uncertainDeliveryIds={uncertainDeliveryIds(records)} />)
    expect(screen.queryByTestId('msg-delivery-uncertain-u') !== null).toBe(reason !== 'admission_pending' && reason !== 'stopped_before_ack')
  })
}
