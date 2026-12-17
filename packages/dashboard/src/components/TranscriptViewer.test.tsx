/**
 * TranscriptViewer tests (#6863, epic #6765).
 *
 * Covers the loading/empty/error/ready states, the structural read-only
 * guarantee (no composer/input rendered anywhere), and that a fetched
 * transcript renders through the shared ChatView renderer.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { TranscriptViewer } from './TranscriptViewer'
import type { ChatMessage } from '@chroxy/store-core'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

afterEach(cleanup)

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    type: 'response',
    content: 'Hello from the transcript',
    timestamp: Date.parse('2026-03-01T12:00:00Z'),
    ...overrides,
  }
}

describe('TranscriptViewer (#6863)', () => {
  it('shows a loading indicator while status is loading', () => {
    render(
      <TranscriptViewer
        conversationId="conv-1"
        status="loading"
        messages={[]}
        error={null}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )
    expect(screen.getByTestId('transcript-viewer-loading')).toBeInTheDocument()
    expect(screen.queryByTestId('transcript-viewer-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('transcript-viewer-empty')).not.toBeInTheDocument()
  })

  it('shows an empty state when the transcript has no messages', () => {
    render(
      <TranscriptViewer
        conversationId="conv-1"
        status="ready"
        messages={[]}
        error={null}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )
    expect(screen.getByTestId('transcript-viewer-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument()
  })

  it('shows a clear error state without crashing, and offers Retry', () => {
    render(
      <TranscriptViewer
        conversationId="conv-1"
        status="error"
        messages={[]}
        error="Conversation not found: conv-1"
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )
    const errorEl = screen.getByTestId('transcript-viewer-error')
    expect(errorEl).toHaveTextContent('Conversation not found: conv-1')
    expect(screen.getByTestId('transcript-viewer-retry')).toBeInTheDocument()
  })

  it('falls back to a generic error message when none is provided', () => {
    render(
      <TranscriptViewer
        conversationId="conv-1"
        status="error"
        messages={[]}
        error={null}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )
    expect(screen.getByTestId('transcript-viewer-error')).toHaveTextContent('Failed to load transcript.')
  })

  it('clicking Retry calls onRetry', () => {
    const onRetry = vi.fn()
    render(
      <TranscriptViewer
        conversationId="conv-1"
        status="error"
        messages={[]}
        error="boom"
        onClose={vi.fn()}
        onRetry={onRetry}
      />,
    )
    fireEvent.click(screen.getByTestId('transcript-viewer-retry'))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('renders a fetched transcript using the shared chat renderer', () => {
    render(
      <TranscriptViewer
        conversationId="conv-1"
        status="ready"
        messages={[
          makeMessage({ id: 'u1', type: 'user_input', content: 'What does this function do?' }),
          makeMessage({ id: 'r1', type: 'response', content: 'It reads a file.' }),
        ]}
        error={null}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )
    expect(screen.getByTestId('chat-view')).toBeInTheDocument()
    expect(screen.getByText('What does this function do?')).toBeInTheDocument()
    expect(screen.getByText('It reads a file.')).toBeInTheDocument()
  })

  it('clicking Close calls onClose', () => {
    const onClose = vi.fn()
    render(
      <TranscriptViewer
        conversationId="conv-1"
        status="ready"
        messages={[]}
        error={null}
        onClose={onClose}
        onRetry={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('transcript-viewer-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('carries the conversationId onto the transcript body for correlation', () => {
    render(
      <TranscriptViewer
        conversationId="conv-abc-123"
        status="ready"
        messages={[]}
        error={null}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )
    expect(screen.getByTestId('transcript-viewer-body')).toHaveAttribute('data-conversation-id', 'conv-abc-123')
  })

  // Structural read-only guarantee: NO composer/input control anywhere in
  // this component's tree, in any status — not just "the button is hidden".
  describe('read-only structural guarantee', () => {
    const statuses: Array<{ status: 'loading' | 'ready' | 'error'; messages: ChatMessage[]; error: string | null }> = [
      { status: 'loading', messages: [], error: null },
      { status: 'ready', messages: [makeMessage()], error: null },
      { status: 'error', messages: [], error: 'boom' },
    ]

    for (const { status, messages, error } of statuses) {
      it(`renders no composer/input-bar or textarea while status is ${status}`, () => {
        render(
          <TranscriptViewer
            conversationId="conv-1"
            status={status}
            messages={messages}
            error={error}
            onClose={vi.fn()}
            onRetry={vi.fn()}
          />,
        )
        expect(screen.queryByTestId('input-bar')).not.toBeInTheDocument()
        expect(document.querySelector('textarea')).toBeNull()
      })
    }

    it('renders no permission/question prompt approve-or-answer controls for an unresolved prompt entry', () => {
      // A permission-request-shaped entry (requestId + expiresAt + unanswered)
      // — in the live view this would render the INTERACTIVE PermissionPrompt
      // with an onRespond wired to a real decision. The transcript viewer must
      // never wire that; it's expected to fall back to a plain read-only bubble.
      render(
        <TranscriptViewer
          conversationId="conv-1"
          status="ready"
          messages={[
            makeMessage({
              id: 'p1',
              type: 'prompt',
              content: 'Bash: rm -rf /tmp/scratch',
              requestId: 'req-1',
              tool: 'Bash',
            }),
          ]}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
        />,
      )
      // No approve/deny/allow control of any kind should be present.
      expect(screen.queryByRole('button', { name: /allow/i })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /deny/i })).not.toBeInTheDocument()
    })
  })

  // #7365 review (S2) — integration coverage the reviewer found missing: the
  // reviewer mutated `summary.requestIds[0]` to the LAST index at this
  // component's own call site (TranscriptViewer.tsx) and every existing test
  // stayed green, because nothing here exercised the real splice-then-render
  // path for a `permission-expired-summary` row.
  describe('end-of-turn permission-expired summary (#7365)', () => {
    it('renders the summary for a closed conversation, jump link targeting the FIRST expired prompt', () => {
      const past = Date.now() - 1000
      render(
        <TranscriptViewer
          conversationId="conv-1"
          status="ready"
          messages={[
            makeMessage({ id: 'u1', type: 'user_input', content: 'do the thing' }),
            makeMessage({ id: 'p1', type: 'prompt', content: 'Bash: rm -rf /tmp/scratch', requestId: 'req-1', tool: 'Bash', expiresAt: past }),
            makeMessage({ id: 'p2', type: 'prompt', content: 'Write: scratch.txt', requestId: 'req-2', tool: 'Write', expiresAt: past }),
          ]}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
        />,
      )
      const summaryEl = screen.getByTestId('permission-expired-summary')
      expect(summaryEl).toHaveTextContent('2 permissions expired without a response')
      const link = screen.getByTestId('permission-expired-summary-jump')
      expect(link).toHaveAttribute('href', '#perm-desc-req-1')
      expect(link).not.toHaveAttribute('href', '#perm-desc-req-2')
    })

    it('renders no summary when every permission in the transcript was answered', () => {
      render(
        <TranscriptViewer
          conversationId="conv-1"
          status="ready"
          messages={[
            makeMessage({ id: 'u1', type: 'user_input', content: 'do the thing' }),
            makeMessage({ id: 'p1', type: 'prompt', content: 'Bash: ls', requestId: 'req-1', tool: 'Bash', answered: 'allow' }),
          ]}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
        />,
      )
      expect(screen.queryByTestId('permission-expired-summary')).not.toBeInTheDocument()
    })

    // #7365 review round 3 (Critical #1) — a closed conversation has no
    // `result` entry to mark a `turnBoundary` on at all (the JSONL transcript
    // this component's data comes from never carries one), so it must use
    // `user_input` position instead — verified end-to-end here rather than
    // just at the pure-aggregator level, since the bug was "the whole
    // conversation collapses into one card".
    it('a closed conversation with an expired permission in EACH of 2 turns renders 2 separate cards', () => {
      const past = Date.now() - 1000
      render(
        <TranscriptViewer
          conversationId="conv-1"
          status="ready"
          messages={[
            makeMessage({ id: 'u1', type: 'user_input', content: 'first thing' }),
            makeMessage({ id: 'p1', type: 'prompt', content: 'Bash: ls', requestId: 'req-1', tool: 'Bash', expiresAt: past }),
            makeMessage({ id: 'r1', type: 'response', content: 'done with the first thing' }),
            makeMessage({ id: 'u2', type: 'user_input', content: 'second thing' }),
            makeMessage({ id: 'p2', type: 'prompt', content: 'Write: out.txt', requestId: 'req-2', tool: 'Write', expiresAt: past }),
            makeMessage({ id: 'r2', type: 'response', content: 'done with the second thing' }),
          ]}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
        />,
      )
      const summaryEls = screen.getAllByTestId('permission-expired-summary')
      expect(summaryEls).toHaveLength(2)
      expect(summaryEls[0]).toHaveTextContent('1 permission expired without a response')
      expect(summaryEls[1]).toHaveTextContent('1 permission expired without a response')
      const links = screen.getAllByTestId('permission-expired-summary-jump')
      expect(links[0]).toHaveAttribute('href', '#perm-desc-req-1')
      expect(links[1]).toHaveAttribute('href', '#perm-desc-req-2')
    })
  })

  // #6894 -- the live chat folds a run of identical resolved permission prompts
  // into one counted row. A closed conversation has no group payloads to draw it
  // from, so it must keep every prompt as its own line rather than a blank row.
  describe('resolved permission prompts are not grouped in a closed transcript (#6894)', () => {
    it('renders each of two identical answered prompts, with no group row', () => {
      render(
        <TranscriptViewer
          conversationId="conv-1"
          status="ready"
          messages={[
            makeMessage({ id: 'p1', type: 'prompt', content: 'Bash: ls /tmp/unique-marker', requestId: 'req-1', tool: 'Bash', answered: 'allow' }),
            makeMessage({ id: 'p2', type: 'prompt', content: 'Bash: ls /tmp/unique-marker', requestId: 'req-2', tool: 'Bash', answered: 'allow' }),
          ]}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
        />,
      )
      expect(screen.queryByTestId('perm-group')).not.toBeInTheDocument()
      expect(screen.getAllByText(/unique-marker/)).toHaveLength(2)
    })
  })
  // #9652 -- a tool call exactly as the server sends it: name in `tool`, the
  // input as a JSON string in `content`, no tool-use id.
  describe('tool calls render as tool bubbles (#9652)', () => {
    function renderMessages(messages: ChatMessage[]) {
      return render(
        <TranscriptViewer
          conversationId="conv-1"
          status="ready"
          messages={messages}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
        />,
      )
    }
    const call = (over: Partial<ChatMessage> = {}) =>
      makeMessage({ id: 't1', type: 'tool_use', tool: 'Bash', content: JSON.stringify({ command: 'ls' }), ...over })

    it('shows the tool name and a readable summary, not the raw input JSON', () => {
      const { container } = renderMessages([call()])
      expect(screen.getByText('Bash')).toBeInTheDocument()
      expect(screen.getByTestId('tool-input-summary').textContent).toBe('ls')
      expect(container.textContent ?? '').not.toContain('{"command"')
      // Nothing is in flight in a closed conversation: no running pulse.
      expect(container.querySelector('.tool-bubble-pulse')).toBeNull()
    })

    it('a run of tool calls: the header counts them, expanding shows each name and summary, never raw JSON', () => {
      const { container } = renderMessages([
        call({ id: 'g1', content: JSON.stringify({ command: 'ls -la' }) }),
        call({ id: 'g2', tool: 'Read', content: JSON.stringify({ file_path: '/tmp/a.txt' }) }),
      ])
      const header = screen.getByTestId('tool-group-header')
      expect(header.textContent ?? '').toContain('2 tools used')
      // Open it the way a user does (a group that is already open stays open).
      if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header)
      const rowText = (id: string, cls: string) =>
        screen.getByTestId(`tool-group-entry-row-${id}`).querySelector(cls)?.textContent
      expect(rowText('g1', '.tool-group-entry-name')).toBe('Bash')
      expect(rowText('g1', '.tool-group-entry-input')).toBe('ls -la')
      expect(rowText('g2', '.tool-group-entry-name')).toBe('Read')
      expect(rowText('g2', '.tool-group-entry-input')).toBe('/tmp/a.txt')
      // Expand a row: its Input panel is the readable form, not the wire string.
      fireEvent.click(screen.getByTestId('tool-group-entry-row-g1'))
      const detail = screen.getByTestId('tool-group-entry-detail-g1')
      const inputPre = detail.querySelector('.tool-group-entry-detail-section pre')
      // The indented, formatted input of THIS call; not the wire string and not another call's.
      expect(inputPre?.textContent).toBe('{\n  "command": "ls -la"\n}')
      expect(container.textContent ?? '').not.toContain('{"command"')
    })

    it('a call with no tool name still renders, as a generic Tool', () => {
      renderMessages([call({ tool: undefined })])
      expect(screen.getByText('Tool')).toBeInTheDocument()
      expect(screen.getByTestId('tool-input-summary').textContent).toBe('ls')
    })

    it('empty content renders the bubble without a summary or the word undefined', () => {
      const { container } = renderMessages([call({ content: '' })])
      expect(screen.getByText('Bash')).toBeInTheDocument()
      expect(container.textContent ?? '').not.toContain('undefined')
    })

    it('non-JSON content is shown as plain text without throwing', () => {
      const { container } = renderMessages([call({ content: 'not { json' })])
      expect(screen.getByText('Bash')).toBeInTheDocument()
      expect(screen.getByTestId('tool-input-summary').textContent).toBe('not { json')
      expect(container.textContent ?? '').not.toContain('undefined')
    })

    it('JSON content that is not an object is kept as text', () => {
      renderMessages([call({ content: '42' })])
      expect(screen.getByTestId('tool-input-summary').textContent).toBe('42')
    })
    // #9667 -- the transcript records no results, so the viewer says nothing
    // about one: no success tick, no "(no result)", no RESULT section, no pulse.
    describe('results are not recorded (#9667)', () => {
      const openGroup = () => {
        const header = screen.getByTestId('tool-group-header')
        if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header)
      }
      const two = () => [
        call({ id: 'g1', content: JSON.stringify({ command: 'ls -la' }) }),
        call({ id: 'g2', tool: 'Read', content: JSON.stringify({ file_path: '/tmp/a.txt' }) }),
      ]

      it('a group row has no tick, and its expanded detail has no RESULT section or "(no result)"', () => {
        const { container } = renderMessages(two())
        openGroup()
        for (const id of ['g1', 'g2']) {
          const marker = screen.getByTestId(`tool-group-entry-row-${id}`).querySelector('.tool-group-entry-marker')
          expect(marker?.className).toContain('--unrecorded')
          expect(marker?.className).not.toContain('--complete')
          expect(marker?.textContent).not.toBe('\u2713')
        }
        fireEvent.click(screen.getByTestId('tool-group-entry-row-g1'))
        const labels = Array.from(container.querySelectorAll('.tool-group-entry-detail-label')).map((n) => n.textContent)
        expect(labels).toEqual(['Input'])
        expect(container.textContent ?? '').not.toContain('(no result')
        expect(container.querySelector('.tool-group-pulse, .tool-bubble-pulse')).toBeNull()
      })

      it('a single bubble has no running pulse', () => {
        const { container } = renderMessages([call()])
        expect(container.querySelector('.tool-bubble-pulse')).toBeNull()
      })

      it('a single call expands to its full input, by click and by keyboard, with aria-expanded', () => {
        const long = 'echo ' + 'x'.repeat(300)
        // A trailing call opens by itself (#4313); a closing reply makes this one start collapsed.
        renderMessages([call({ content: JSON.stringify({ command: long }) }), makeMessage({ id: 'r1' })])
        const bubble = screen.getByTestId('tool-bubble-t1')
        expect(bubble.getAttribute('aria-expanded')).toBe('false')
        expect(screen.getByTestId('tool-input-summary').textContent).toHaveLength(100)
        expect(screen.queryByTestId('tool-input-partial-t1')).toBeNull()
        fireEvent.click(bubble)
        expect(bubble.getAttribute('aria-expanded')).toBe('true')
        const full = screen.getByTestId('tool-input-partial-t1').textContent ?? ''
        expect(full).toContain(long)
        fireEvent.keyDown(bubble, { key: 'Enter' })
        expect(bubble.getAttribute('aria-expanded')).toBe('false')
        expect(screen.queryByTestId('tool-input-partial-t1')).toBeNull()
      })

      it('a non-object input gives a group row the same short summary a single bubble shows', () => {
        renderMessages([
          call({ id: 'g1', content: 'not { json' }),
          call({ id: 'g2', content: '42' }),
        ])
        openGroup()
        const input = (id: string) =>
          screen.getByTestId(`tool-group-entry-row-${id}`).querySelector('.tool-group-entry-input')?.textContent
        expect(input('g1')).toBe('not { json')
        expect(input('g2')).toBe('42')
      })

      it('the viewer lets an expanded group list take its full height and keeps tool rows at 44px', () => {
        // jsdom has no layout, so the stylesheet is the only place this lives.
        const css = readFileSync(resolve(__dirname, 'TranscriptViewer.css'), 'utf8')
        const block = (selector: string) => {
          const at = css.indexOf(selector)
          if (at < 0) return ''
          return css.slice(css.indexOf('{', at), css.indexOf('}', at))
        }
        expect(block('.transcript-viewer-body .tool-group-list {')).toContain('max-height: none')
        const tall = block('.transcript-viewer-body .tool-bubble,')
        expect(tall).toContain('min-height: 44px')
        expect(css).toContain('.transcript-viewer-body .tool-group-entry-row')
      })
    })

    it('does not re-parse earlier tool inputs on each frame while loading (#9667)', () => {
      const contents = Array.from({ length: 6 }, (_, i) => JSON.stringify({ command: `cmd-${i}` }))
      const all = contents.map((c, i) => call({ id: `p${i}`, content: c }))
      const parse = vi.spyOn(JSON, 'parse')
      const parsedOf = () => parse.mock.calls.filter((a) => contents.includes(a[0] as string)).length
      try {
        const props = { conversationId: 'conv-1', error: null, onClose: vi.fn(), onRetry: vi.fn() }
        const view = render(<TranscriptViewer {...props} status="loading" messages={[]} />)
        for (let n = 1; n <= all.length; n++) {
          view.rerender(<TranscriptViewer {...props} status="loading" messages={all.slice(0, n)} />)
        }
        expect(parsedOf()).toBe(0)
        view.rerender(<TranscriptViewer {...props} status="ready" messages={all} />)
        // Once per call, when the transcript becomes ready.
        expect(parsedOf()).toBe(all.length)
      } finally {
        parse.mockRestore()
      }
    })
  })
})

// #9649 — holder banner, Take over control, refusal.
describe('TranscriptViewer takeover (#9649)', () => {
  const base = {
    conversationId: 'conv-1',
    status: 'ready' as const,
    messages: [makeMessage()],
    error: null,
    onClose: vi.fn(),
    onRetry: vi.fn(),
  }

  it('a caller passing none of the new props renders no banner, control, reason or refusal', () => {
    const { unmount } = render(<TranscriptViewer {...base} />)
    for (const id of [
      'transcript-viewer-holder-banner', 'transcript-viewer-holder-free', 'transcript-viewer-take-over',
      'transcript-viewer-take-over-reason', 'transcript-viewer-recheck', 'transcript-viewer-takeover-refusal',
    ]) {
      expect(screen.queryByTestId(id)).toBeNull()
    }
    unmount()
  })

  it('held: banner naming the holder, disabled Take over with its reason, and a working Check again', () => {
    const onTakeOver = vi.fn()
    const onRecheck = vi.fn()
    const { unmount } = render(
      <TranscriptViewer {...base} canTakeOver held holderName="the Claude desktop app" onTakeOver={onTakeOver} onRecheck={onRecheck} />,
    )
    const banner = screen.getByTestId('transcript-viewer-holder-banner')
    expect(banner).toHaveTextContent('Open in the Claude desktop app. Read-only here until it is closed there.')
    expect(banner).toHaveAttribute('role', 'status')
    const take = screen.getByTestId('transcript-viewer-take-over')
    expect(take).toBeDisabled()
    expect(screen.getByTestId('transcript-viewer-take-over-reason')).toHaveTextContent('Close it in the Claude desktop app to take over.')
    fireEvent.click(take)
    expect(onTakeOver).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('transcript-viewer-recheck'))
    expect(onRecheck).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('not held: Take over is enabled and calls onTakeOver; no banner, no reason, no recheck', () => {
    const onTakeOver = vi.fn()
    const { unmount } = render(<TranscriptViewer {...base} canTakeOver onTakeOver={onTakeOver} onRecheck={vi.fn()} />)
    const take = screen.getByTestId('transcript-viewer-take-over')
    expect(take).toBeEnabled()
    expect(take).toHaveTextContent('Resume')
    fireEvent.click(take)
    expect(onTakeOver).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('transcript-viewer-holder-banner')).toBeNull()
    expect(screen.queryByTestId('transcript-viewer-take-over-reason')).toBeNull()
    expect(screen.queryByTestId('transcript-viewer-recheck')).toBeNull()
    expect(screen.queryByTestId('transcript-viewer-holder-free')).toBeNull()
    unmount()
  })

  it('once the holder lets go, "No longer open elsewhere." replaces the banner', () => {
    const props = { ...base, canTakeOver: true, onTakeOver: vi.fn(), holderName: 'a terminal' }
    const { rerender, unmount } = render(<TranscriptViewer {...props} held />)
    expect(screen.getByTestId('transcript-viewer-holder-banner')).toBeInTheDocument()
    rerender(<TranscriptViewer {...props} held={false} />)
    expect(screen.queryByTestId('transcript-viewer-holder-banner')).toBeNull()
    expect(screen.getByTestId('transcript-viewer-holder-free')).toHaveTextContent('No longer open elsewhere.')
    expect(screen.getByTestId('transcript-viewer-take-over')).toBeEnabled()
    expect(screen.getByTestId('transcript-viewer-take-over')).toHaveTextContent('Take over')
    unmount()
  })

  it('labels the control by what it does: Resume when never held, Take over otherwise', () => {
    const props = { ...base, canTakeOver: true, onTakeOver: vi.fn() }
    const label = () => screen.getByTestId('transcript-viewer-take-over').textContent
    const a = render(<TranscriptViewer {...props} />)
    expect(label()).toBe('Resume Conversation')
    a.rerender(<TranscriptViewer {...props} takeoverPending />)
    expect(label()).toBe('Resuming…')
    a.unmount()

    const b = render(<TranscriptViewer {...props} held />)
    expect(label()).toBe('Take over')
    expect(screen.getByTestId('transcript-viewer-take-over')).toHaveAttribute('aria-describedby', 'transcript-viewer-take-over-reason')
    b.rerender(<TranscriptViewer {...props} takeoverPending held />)
    expect(label()).toBe('Taking over…')
    b.unmount()

    const c = render(<TranscriptViewer {...props} takeoverRefusal="Nope." />)
    expect(label()).toBe('Take over')
    c.unmount()
  })

  it('a refusal on a conversation that reads as free also says it is no longer open elsewhere', () => {
    const { unmount } = render(<TranscriptViewer {...base} canTakeOver onTakeOver={vi.fn()} takeoverRefusal="Still open." />)
    expect(screen.getByTestId('transcript-viewer-holder-free')).toBeInTheDocument()
    unmount()
  })

  it('pending: disabled with the Taking over label', () => {
    const { unmount } = render(<TranscriptViewer {...base} canTakeOver takeoverPending onTakeOver={vi.fn()} />)
    const take = screen.getByTestId('transcript-viewer-take-over')
    expect(take).toBeDisabled()
    expect(take).toHaveTextContent('Resuming…')
    // The reason element is not rendered while pending, so nothing may point at it.
    expect(take).not.toHaveAttribute('aria-describedby')
    unmount()
  })

  it('shows the refusal as a persistent alert', () => {
    const { unmount } = render(
      <TranscriptViewer {...base} canTakeOver held holderName="a terminal" onTakeOver={vi.fn()} takeoverRefusal="Close it, then take it over." />,
    )
    const alert = screen.getByTestId('transcript-viewer-takeover-refusal')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveTextContent('Close it, then take it over.')
    unmount()
  })

  it('has no Take over control when the conversation is not listed (canTakeOver false)', () => {
    const { unmount } = render(<TranscriptViewer {...base} held holderName="a terminal" onTakeOver={vi.fn()} onRecheck={vi.fn()} />)
    expect(screen.getByTestId('transcript-viewer-holder-banner')).toBeInTheDocument()
    expect(screen.queryByTestId('transcript-viewer-take-over')).toBeNull()
    expect(screen.queryByTestId('transcript-viewer-recheck')).toBeNull()
    unmount()
  })

  it('keeps every new button at a 44px minimum', () => {
    const src = readFileSync(resolve(__dirname, 'TranscriptViewer.css'), 'utf8')
    const tall = /\.transcript-viewer-button-tall\s*\{[^}]*min-height:\s*44px/.test(src)
    expect(tall).toBe(true)
    const { unmount } = render(<TranscriptViewer {...base} canTakeOver held onTakeOver={vi.fn()} onRecheck={vi.fn()} />)
    expect(screen.getByTestId('transcript-viewer-take-over')).toHaveClass('transcript-viewer-button-tall')
    expect(screen.getByTestId('transcript-viewer-recheck')).toHaveClass('transcript-viewer-button-tall')
    unmount()
  })
})

// #7828 — what each non-success state says, and what Resume says per provider.
describe('TranscriptViewer failure states and Resume wording (#7828)', () => {
  const base = {
    conversationId: 'conv-1',
    status: 'error' as const,
    messages: [makeMessage()],
    onClose: vi.fn(),
    onRetry: vi.fn(),
  }

  it.each([
    ["Transcript viewing isn't available for Codex conversations yet."],
    ['Transcript file not found'],
    ['Transcript is damaged and cannot be read'],
    ['Not authorized to view this conversation'],
    ['Unknown transcript provider: acme'],
  ])('renders the reason as plain words and no transcript body: %s', (reason) => {
    render(<TranscriptViewer {...base} error={reason} />)
    expect(screen.getByTestId('transcript-viewer-error')).toHaveTextContent(reason)
    expect(screen.queryByTestId('transcript-viewer-empty')).toBeNull()
    expect(screen.queryByText('Hello from the transcript')).toBeNull()
  })

  it('renders markup in a server reason as text, not as elements', () => {
    render(<TranscriptViewer {...base} error="<b>bold</b> reason" />)
    const box = screen.getByTestId('transcript-viewer-error')
    expect(box.textContent).toBe('<b>bold</b> reason')
    expect(box.querySelector('b')).toBeNull()
  })

  it('names Resume per provider and says it is not the read-only view', () => {
    const props = { ...base, status: 'ready' as const, error: null, canTakeOver: true, onTakeOver: vi.fn() }
    const a = render(<TranscriptViewer {...props} provider="codex" />)
    expect(screen.getByTestId('transcript-viewer-take-over')).toHaveTextContent('Resume Codex Thread')
    expect(screen.getByTestId('transcript-viewer-readonly-badge')).toHaveTextContent('viewing does not resume')
    a.unmount()
    render(<TranscriptViewer {...props} provider="claude" />)
    expect(screen.getByTestId('transcript-viewer-take-over')).toHaveTextContent('Resume Conversation')
  })

  it('a provider that cannot be resumed gets a disabled Resume with its reason tied by aria-describedby', () => {
    const onTakeOver = vi.fn()
    render(
      <TranscriptViewer {...base} status="ready" error={null} canTakeOver onTakeOver={onTakeOver} provider="gemini" />,
    )
    const btn = screen.getByTestId('transcript-viewer-take-over')
    expect(btn).toBeDisabled()
    const reason = screen.getByTestId('transcript-viewer-take-over-reason')
    expect(reason).toHaveTextContent("Gemini conversations can't be resumed from here.")
    expect(btn.getAttribute('aria-describedby')).toBe(reason.id)
    fireEvent.click(btn)
    expect(onTakeOver).not.toHaveBeenCalled()
  })

  it('cannot resume AND held: resume label, disabled, cannot-resume reason, no Check again, no promise of taking over', () => {
    render(
      <TranscriptViewer
        {...base} status="ready" error={null} canTakeOver held provider="gemini"
        holderName="a terminal" onTakeOver={vi.fn()} onRecheck={vi.fn()}
      />,
    )
    const btn = screen.getByTestId('transcript-viewer-take-over')
    expect(btn).toHaveTextContent('Resume Conversation')
    expect(btn).toBeDisabled()
    const reason = document.getElementById(btn.getAttribute('aria-describedby') ?? '')
    expect(reason).not.toBeNull()
    expect(reason!.textContent).toBe("Gemini conversations can't be resumed from here.")
    expect(screen.queryByTestId('transcript-viewer-recheck')).toBeNull()
    expect(screen.getByTestId('transcript-viewer-holder-banner').textContent).toBe('Open in a terminal. Read-only here.')
  })

  it('cannot resume after a refused takeover: still no Take over label and no Check again', () => {
    render(
      <TranscriptViewer
        {...base} status="ready" error={null} canTakeOver provider="gemini" takeoverRefusal="Held."
        onTakeOver={vi.fn()} onRecheck={vi.fn()}
      />,
    )
    expect(screen.getByTestId('transcript-viewer-take-over')).toHaveTextContent('Resume Conversation')
    expect(screen.queryByTestId('transcript-viewer-recheck')).toBeNull()
  })

  it('Retry is offered for an ordinary error and withheld when retrying cannot help', () => {
    const a = render(<TranscriptViewer {...base} error="Transcript file not found" />)
    expect(screen.getByTestId('transcript-viewer-retry')).toBeInTheDocument()
    a.unmount()
    render(<TranscriptViewer {...base} error="Not available" canRetry={false} />)
    expect(screen.queryByTestId('transcript-viewer-retry')).toBeNull()
  })
})

describe('TranscriptViewer has no open-in-Files route (#7363 part 2)', () => {
  it('Ctrl+click and the menu on a path copy only; nothing is sent or opened', async () => {
    const { useConnectionStore } = await import('../store/connection')
    const { caretProbe, geometryProbe } = await import('../lib/chatCopyTargets')
    const { act } = await import('@testing-library/react')
    const opener = vi.fn()
    const original = useConnectionStore.getState().openFileFromChat
    useConnectionStore.setState({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'one', cwd: '/work/app' }] as never,
      serverCapabilities: { ...useConnectionStore.getState().serverCapabilities, ide: true },
      openFileFromChat: opener,
    })
    vi.spyOn(geometryProbe, 'pointInRange').mockReturnValue(true)
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)')
    try {
      render(
        <TranscriptViewer
          conversationId="conv-1"
          status="ready"
          messages={[makeMessage({ content: 'It fails at src/a.ts:3 today' })]}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
        />,
      )
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node: Text | null = null
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if ((n as Text).data.includes('src/a.ts') && n.parentElement?.closest('.msg')) node = n as Text
      }
      expect(node).not.toBeNull()
      vi.spyOn(caretProbe, 'at').mockReturnValue({ node: node!, offset: node!.data.indexOf('src/a.ts') + 2 })
      const el = node!.parentElement!
      const init = { button: 0, ctrlKey: true, clientX: 40, clientY: 50 }
      const downNotCancelled = fireEvent.mouseDown(el, init)
      fireEvent.click(el, init)
      expect(downNotCancelled).toBe(true)
      expect(opener).not.toHaveBeenCalled()
      act(() => { el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })) })
      expect(screen.getAllByRole('menuitem').map((li) => li.textContent)).toEqual(['Copy path', 'Copy path with line'])
    } finally {
      useConnectionStore.setState({ openFileFromChat: original })
      vi.restoreAllMocks()
    }
  })
})
