/**
 * ToolGroup component tests (#3747).
 *
 * Covers the collapsible block that wraps a contiguous run of tool calls:
 * header summary + tool-type breakdown, default-state rules (collapsed when
 * done, expanded while active), keyboard accessibility, and the
 * thinking-message presentation.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import type { ChatMessage, ToolResultImage } from '@chroxy/store-core'
import { ToolGroup } from './ToolGroup'
import { INITIAL_THUMBNAIL_LIMIT } from './ToolResultImageGrid'
import { installThumbnailStubs, type ThumbnailStubs } from '../utils/tool-image-thumbnail-stubs'

afterEach(cleanup)

function tool(id: string, name: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    type: 'tool_use',
    content: '',
    timestamp: 0,
    tool: name,
    ...extra,
  }
}

function thinking(id: string): ChatMessage {
  return { id, type: 'thinking', content: '', timestamp: 0 }
}

describe('ToolGroup', () => {
  it.each([
    ['stdout: line-one\n[aborted, exit=killed, signal=SIGTERM, ~2600ms]', true],
    ['Interrupted by user before execution', false],
    ['Request cancelled', false],
  ])('shows stopped output but hides placeholder %j (#9783)', (result, visible) => {
    render(<ToolGroup isActive messages={[tool('stopped', 'Bash', {
      toolResult: result as string,
      toolResultTerminatedReason: 'user_stop',
      toolResultIsError: true,
    })]} />)
    fireEvent.click(screen.getByTestId('tool-group-entry-row-stopped'))
    const detail = screen.getByTestId('tool-group-entry-detail-stopped')
    expect(detail).toHaveTextContent('Stopped. Check whether it took effect before retrying.')
    expect(detail.textContent?.includes(result as string)).toBe(visible)
    if (visible) {
      const note = screen.getByTestId('tool-group-entry-terminated-note-stopped')
      const results = detail.querySelectorAll('pre')
      expect(note.compareDocumentPosition(results[results.length - 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('renders the summary with tool-type breakdown', () => {
    const messages = [
      tool('1', 'Bash'),
      tool('2', 'Bash'),
      tool('3', 'Read'),
    ]
    render(<ToolGroup messages={messages} isActive={false} />)
    expect(screen.getByText(/3 tools used/)).toBeInTheDocument()
    expect(screen.getByText(/2 Bash, 1 Read/)).toBeInTheDocument()
  })

  it('uses singular "tool" when there is one tool', () => {
    render(<ToolGroup messages={[tool('1', 'Bash')]} isActive={false} />)
    expect(screen.getByText(/1 tool used/)).toBeInTheDocument()
    expect(screen.queryByText(/1 tools/)).not.toBeInTheDocument()
  })

  it('shows "Working..." while active', () => {
    render(<ToolGroup messages={[tool('1', 'Bash')]} isActive={true} />)
    expect(screen.getByText(/Working\.\.\./)).toBeInTheDocument()
  })

  it('starts expanded when active', () => {
    const messages = [tool('1', 'Bash'), tool('2', 'Read')]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('tool-group-list')).toBeInTheDocument()
  })

  it('starts collapsed when not active', () => {
    render(<ToolGroup messages={[tool('1', 'Bash')]} isActive={false} />)
    expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('tool-group-list')).not.toBeInTheDocument()
  })

  it('expands on click and shows one entry per tool', () => {
    const messages = [
      tool('1', 'Bash', { toolInput: { command: 'ls' } }),
      tool('2', 'Read', { toolInput: { file_path: '/etc/hosts' } }),
    ]
    render(<ToolGroup messages={messages} isActive={false} />)
    // #4282 — the toggle target is the header <button>, not the outer
    // (now plain) container.
    fireEvent.click(screen.getByTestId('tool-group-header'))
    expect(screen.getByTestId('tool-group-list')).toBeInTheDocument()
    expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('Bash')
    expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('ls')
    expect(screen.getByTestId('tool-group-entry-2')).toHaveTextContent('Read')
    expect(screen.getByTestId('tool-group-entry-2')).toHaveTextContent('/etc/hosts')
  })

  // #4282 — keyboard activation is now handled natively by the header
  // <button> rather than a hand-rolled onKeyDown on a role="button"
  // <div>. JSDOM doesn't simulate the UA's keyboard-to-click translation
  // for a native <button>, so we exercise the toggle via the equivalent
  // click event that the UA would dispatch on Enter/Space release. The
  // "ignore repeated Space" concern from the role-div era is also
  // delegated to the platform: browsers only fire `click` on Space keyup,
  // so a held-down Space never auto-repeats the toggle.
  it('toggles via the header button (keyboard activation handled natively)', () => {
    render(<ToolGroup messages={[tool('1', 'Bash')]} isActive={false} />)
    const group = screen.getByTestId('tool-group')
    const header = screen.getByTestId('tool-group-header')
    expect(header.tagName).toBe('BUTTON')
    fireEvent.click(header)
    expect(group).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(header)
    expect(group).toHaveAttribute('aria-expanded', 'false')
  })

  it('renders a check marker when the tool has a result, otherwise a chevron', () => {
    const messages = [
      tool('1', 'Bash', { toolResult: 'output' }),
      tool('2', 'Read'),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('✓')
    expect(screen.getByTestId('tool-group-entry-2')).toHaveTextContent('›')
  })

  it('renders an error marker (✕) + error attribute for a failed tool_result (#6712)', () => {
    const messages = [
      tool('1', 'db/query', { toolResult: 'connection refused', toolResultIsError: true }),
      tool('2', 'Bash', { toolResult: 'ok' }),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    const errored = screen.getByTestId('tool-group-entry-1')
    expect(errored).toHaveTextContent('✕')
    expect(errored).toHaveAttribute('data-error', 'true')
    expect(errored).toHaveClass('tool-group-entry--error')
    // A successful result is unaffected — still the check marker, no error attr.
    const ok = screen.getByTestId('tool-group-entry-2')
    expect(ok).toHaveTextContent('✓')
    expect(ok).not.toHaveAttribute('data-error')
  })

  // #7376 — a tool cut off because its TURN was terminated is not "the command
  // ran and failed". The server marks the synthetic result isError too, so the
  // terminated state must WIN over the failure styling, and a genuine failure
  // must still render as one.
  it('renders a terminated tool as terminated, not as a failure (#7376)', () => {
    const messages = [
      tool('1', 'Bash', {
        toolResult: 'Turn ended (permission-mode switch) before this tool returned a result. Check whether it took effect before retrying.',
        toolResultIsError: true,
        toolResultTerminatedReason: 'permission_mode_switch',
      }),
      tool('2', 'db/query', { toolResult: 'connection refused', toolResultIsError: true }),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    const cut = screen.getByTestId('tool-group-entry-1')
    expect(cut).toHaveAttribute('data-terminated', 'true')
    expect(cut).toHaveClass('tool-group-entry--terminated')
    expect(cut).not.toHaveClass('tool-group-entry--error')
    expect(cut).not.toHaveAttribute('data-error')
    expect(cut).toHaveTextContent('⊘')
    expect(cut).not.toHaveTextContent('✕')
    expect(screen.getByTestId('tool-group-entry-terminated-1')).toBeInTheDocument()
    // Positive control: the genuine failure in the same group is still red.
    const failed = screen.getByTestId('tool-group-entry-2')
    expect(failed).toHaveAttribute('data-error', 'true')
    expect(failed).toHaveClass('tool-group-entry--error')
    expect(failed).not.toHaveAttribute('data-terminated')
    expect(screen.queryByTestId('tool-group-entry-terminated-2')).toBeNull()
  })

  it('a terminated tool states the reason and the next step when expanded, instead of the raw result (#7376)', () => {
    const messages = [
      tool('1', 'Bash', {
        toolResult: 'synthesized placeholder text',
        toolResultIsError: true,
        toolResultTerminatedReason: 'permission_mode_switch',
      }),
      tool('2', 'Read', { toolResult: 'ok' }),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
    const note = screen.getByTestId('tool-group-entry-terminated-note-1')
    expect(note).toHaveTextContent('Turn ended (permission-mode switch) before this tool returned a result')
    expect(note).toHaveTextContent('Check whether it took effect before retrying')
    expect(screen.getByTestId('tool-group-entry-detail-1')).not.toHaveTextContent('synthesized placeholder text')
  })

  // #8363 -- Stop pressed while a tool's permission prompt was pending. The
  // provider writes a denial result saying the USER declined; the row says stopped.
  it('a Stop on a pending permission is badged stopped and says it never ran (#8363)', () => {
    const messages = [
      tool('1', 'Bash', {
        toolResult: "The user doesn't want to proceed with this tool use.",
        toolResultIsError: true,
        toolResultTerminatedReason: 'user_stop_before_run',
      }),
      // CONTROL: a real Deny -- no reason -- keeps the failure styling and its text
      tool('2', 'Bash', { toolResult: "The user doesn't want to proceed with this tool use.", toolResultIsError: true }),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group-entry-terminated-1')).toHaveTextContent('stopped')
    fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
    const note = screen.getByTestId('tool-group-entry-terminated-note-1')
    expect(note).toHaveTextContent('Stopped before this tool ran')
    expect(screen.getByTestId('tool-group-entry-detail-1')).not.toHaveTextContent("doesn't want to proceed")
    const denied = screen.getByTestId('tool-group-entry-2')
    expect(denied).toHaveAttribute('data-error', 'true')
    expect(denied).not.toHaveAttribute('data-terminated')
    expect(screen.queryByTestId('tool-group-entry-terminated-2')).toBeNull()
  })

  it('an unrecognised reason from a newer server still renders as terminated, with generic wording (#7376)', () => {
    const messages = [
      tool('1', 'Bash', { toolResult: 'x', toolResultIsError: true, toolResultTerminatedReason: 'from_the_future' }),
      tool('2', 'Read', { toolResult: 'ok' }),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group-entry-1')).toHaveAttribute('data-terminated', 'true')
    fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
    expect(screen.getByTestId('tool-group-entry-terminated-note-1')).toHaveTextContent('Check whether it took effect before retrying')
  })

  it('counts an empty toolResult as complete (server may emit "")', () => {
    const messages = [
      tool('1', 'Bash', { toolResult: '' }),
      tool('2', 'Read'),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('✓')
    expect(screen.getByTestId('tool-group-entry-2')).toHaveTextContent('›')
  })

  it('counts toolResultImages as complete even when toolResult is missing', () => {
    const messages = [
      tool('1', 'Bash', { toolResultImages: [{ data: 'x', mediaType: 'image/png' }] }),
      tool('2', 'Read'),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('✓')
    expect(screen.getByTestId('tool-group-entry-2')).toHaveTextContent('›')
  })

  it('uses the shared formatter so MCP-prefixed names match the header label', () => {
    const messages = [
      tool('1', 'mcp__github__list_repos'),
      tool('2', 'mcp__github__list_repos'),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByText(/2 Github: List Repos/)).toBeInTheDocument()
    expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('Github: List Repos')
  })

  it('includes serverName in entry labels for non-MCP-prefixed tools', () => {
    const messages = [
      tool('1', 'Read', { serverName: 'fs' }),
      tool('2', 'Read', { serverName: 'fs' }),
    ]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('fs Read')
  })

  it('shows a Thinking entry for thinking messages, no tool/result marker', () => {
    const messages = [thinking('t1'), tool('1', 'Bash')]
    render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group-entry-t1')).toHaveTextContent('Thinking')
  })

  it('falls back to a bare count when there are no tool messages', () => {
    render(<ToolGroup messages={[thinking('t1')]} isActive={false} />)
    expect(screen.getByText(/0 tools used/)).toBeInTheDocument()
    // No breakdown is appended when there are no tools.
    expect(screen.queryByText(/—/)).not.toBeInTheDocument()
  })

  it('shows a pulse indicator only while active', () => {
    const { rerender } = render(<ToolGroup messages={[tool('1', 'Bash')]} isActive={true} />)
    expect(document.querySelector('.tool-group-pulse')).toBeInTheDocument()
    rerender(<ToolGroup messages={[tool('1', 'Bash')]} isActive={false} />)
    expect(document.querySelector('.tool-group-pulse')).not.toBeInTheDocument()
  })

  it('auto-collapses when the run transitions from active to done', () => {
    const messages = [tool('1', 'Bash')]
    const { rerender } = render(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    rerender(<ToolGroup messages={messages} isActive={false} />)
    expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'false')
  })

  it('auto-expands when a new run becomes active', () => {
    const messages = [tool('1', 'Bash')]
    const { rerender } = render(<ToolGroup messages={messages} isActive={false} />)
    expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'false')
    rerender(<ToolGroup messages={messages} isActive={true} />)
    expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
  })

  // #4305 — when a turn ends on a tool run with no follow-up assistant
  // text, the trailing group must stay visible so the Chat tab matches
  // Output-tab chronology. Pre-fix the on-completion auto-collapse
  // silently hid the user's most recent action.
  describe('tail-group behavior (#4305)', () => {
    it('keeps the group expanded after isActive flips to false when isTail', () => {
      const messages = [tool('1', 'Bash'), tool('2', 'Read')]
      const { rerender } = render(
        <ToolGroup messages={messages} isActive={true} isTail={true} />,
      )
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
      rerender(<ToolGroup messages={messages} isActive={false} isTail={true} />)
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    })

    it('starts expanded even when not active if the group is tail', () => {
      const messages = [tool('1', 'Bash'), tool('2', 'Read')]
      render(<ToolGroup messages={messages} isActive={false} isTail={true} />)
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    })

    it('does not retroactively collapse when isTail later flips to false', () => {
      // Turn ends on tool run (tail, expanded). Then a response message
      // arrives and the group is no longer tail. Expansion state must
      // not retroactively change — the user might have left it open.
      const messages = [tool('1', 'Bash'), tool('2', 'Read')]
      const { rerender } = render(
        <ToolGroup messages={messages} isActive={false} isTail={true} />,
      )
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
      rerender(<ToolGroup messages={messages} isActive={false} isTail={false} />)
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    })

    it('still auto-collapses when isActive flips to false and isTail is false', () => {
      // Regression: the existing on-completion collapse must still fire
      // when the group is NOT the tail (i.e., a response follows).
      const messages = [tool('1', 'Bash')]
      const { rerender } = render(
        <ToolGroup messages={messages} isActive={true} isTail={false} />,
      )
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
      rerender(<ToolGroup messages={messages} isActive={false} isTail={false} />)
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'false')
    })

    // #4314 — same-commit flip. If a single store update both ends the
    // stream (isActive: true -> false) AND shifts the tail away from this
    // group (isTail: true -> false) — e.g. a `response` message arrives in
    // the same batch as `stream_end` — the on-completion collapse must
    // still respect the *prior* tail status. Reading isTail via a ref
    // updated on every render snapshots the post-flip value (false), so
    // without a guard the group collapses immediately — the same UX bug
    // #4309 was meant to fix, just on a faster turn.
    it('does not collapse when isActive and isTail flip false in the same render', () => {
      const messages = [tool('1', 'Bash'), tool('2', 'Read')]
      const { rerender } = render(
        <ToolGroup messages={messages} isActive={true} isTail={true} />,
      )
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
      // Both flips land in a single render — the response and stream_end
      // arrived in the same batched store update.
      rerender(<ToolGroup messages={messages} isActive={false} isTail={false} />)
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    })
  })

  // #4279: per-entry expansion. Clicking an inner entry must reveal the full
  // toolInput + toolResult for that entry WITHOUT collapsing the whole group
  // — pre-fix the entry click bubbled to the outer `onClick={toggle}` and
  // shut the entire list. Entries also had no place to render `toolResult`,
  // so even if the click hadn't bubbled the user still couldn't see the
  // command output.
  describe('per-entry expansion (#4279)', () => {
    it('clicking an entry does NOT collapse the parent group', () => {
      const messages = [
        tool('1', 'Bash', { toolInput: { command: 'ls' }, toolResult: 'out' }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      const group = screen.getByTestId('tool-group')
      expect(group).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      // Group stays open. Entry is now in its expanded state.
      expect(group).toHaveAttribute('aria-expanded', 'true')
    })

    it('expanded entry renders toolInput + toolResult; collapsed entry hides them', () => {
      const messages = [
        tool('1', 'Bash', {
          toolInput: { command: 'ls -la /tmp' },
          toolResult: 'total 0\ndrwx------  3 root root',
        }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)

      // Collapsed by default: detail panel not in the DOM.
      expect(screen.queryByTestId('tool-group-entry-detail-1')).not.toBeInTheDocument()

      // Expand by clicking the entry.
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const detail = screen.getByTestId('tool-group-entry-detail-1')
      expect(detail).toBeInTheDocument()
      expect(detail).toHaveTextContent('ls -la /tmp')
      expect(detail).toHaveTextContent('total 0')
      // testing-library collapses runs of whitespace before comparing, so we
      // match the collapsed shape — the source value still has the double
      // space, the equality is just normalized.
      expect(detail).toHaveTextContent('drwx------ 3 root root')

      // Click again to collapse.
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      expect(screen.queryByTestId('tool-group-entry-detail-1')).not.toBeInTheDocument()
    })

    it('multiple entries can be expanded simultaneously', () => {
      const messages = [
        tool('1', 'Bash', { toolInput: { command: 'pwd' }, toolResult: '/home' }),
        tool('2', 'Bash', { toolInput: { command: 'whoami' }, toolResult: 'root' }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      fireEvent.click(screen.getByTestId('tool-group-entry-row-2'))
      expect(screen.getByTestId('tool-group-entry-detail-1')).toHaveTextContent('pwd')
      expect(screen.getByTestId('tool-group-entry-detail-1')).toHaveTextContent('/home')
      expect(screen.getByTestId('tool-group-entry-detail-2')).toHaveTextContent('whoami')
      expect(screen.getByTestId('tool-group-entry-detail-2')).toHaveTextContent('root')
    })

    it('suppresses the raw AskUserQuestion input — the QuestionPrompt card owns the display (#4667 / #5770)', () => {
      // History: #4278 originally rendered AskUserQuestion's raw input in the
      // group as a stopgap so the user could at least read the question. That
      // is now obsolete — #4667 designated the structured QuestionPrompt card
      // (driven by the parallel `user_question` event) as the ONLY render
      // path, and #5770 found the group's detail panel was leaking the raw
      // `{"questions":[...` JSON beside the card on the claude-tui provider
      // (an AskUserQuestion sharing a turn with another tool takes the group
      // path, not the singleton ToolBubble). Both surfaces must suppress.
      const messages = [
        tool('1', 'AskUserQuestion', {
          toolInput: {
            questions: [
              {
                question: 'Which release strategy?',
                options: [{ label: 'Patch' }, { label: 'Minor' }],
              },
            ],
          },
        }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const detail = screen.getByTestId('tool-group-entry-detail-1')
      // The raw question text + options must NOT leak anywhere in the group.
      expect(detail).not.toHaveTextContent('Which release strategy?')
      expect(detail).not.toHaveTextContent('Patch')
      expect(detail).not.toHaveTextContent('Minor')
      // The entry collapses to a quiet placeholder: tool name only. This
      // fixture has no toolResult, so per #7346 the pending copy applies —
      // suppression is about never exposing the CONTENT, not about which
      // placeholder wording is used while pending vs. completed.
      expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('AskUserQuestion')
      expect(detail).toHaveTextContent('(input not received yet)')
    })

    // #7346 (mutant C3 guard): even once the server backfills the finalized
    // input onto a completed tool_result (see store-core's handleToolResult),
    // AskUserQuestion's raw structured toolInput must stay suppressed here —
    // the suppression check runs on `message.tool`, independent of whether
    // toolInput arrived via the original tool_start or a later backfill.
    it('suppresses the raw AskUserQuestion input even once toolInput is backfilled after completion (#7346)', () => {
      const messages = [
        tool('1', 'AskUserQuestion', {
          toolInput: { questions: [{ question: 'Which release strategy?', options: [{ label: 'Patch' }] }] },
          toolResult: 'Patch',
        }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const detail = screen.getByTestId('tool-group-entry-detail-1')
      expect(detail).not.toHaveTextContent('Which release strategy?')
      // Completed (`toolResult` present) + suppressed + no visible input ->
      // the "(no input)" copy, distinct from the pending "(input not
      // received yet)" case exercised above.
      expect(detail).toHaveTextContent('(no input)')
    })

    it('Thinking entries are not expandable (no marker, no detail panel even on click)', () => {
      render(<ToolGroup messages={[thinking('t1')]} isActive={true} />)
      const entry = screen.getByTestId('tool-group-entry-t1')
      fireEvent.click(entry)
      expect(screen.queryByTestId('tool-group-entry-detail-t1')).not.toBeInTheDocument()
      // And the parent group is still open — the click neither collapsed
      // it nor produced a detail panel.
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    })

    // #4284: the Thinking entry is a plain <div> with no role/tabIndex, so
    // it can never receive keyboard focus — any onKeyDown handler attached
    // to it would be dead code. Assert the entry is non-focusable so future
    // refactors don't reintroduce an unreachable keyboard handler without
    // also making the row focusable + announced.
    it('Thinking entry is non-focusable (no tabIndex, no role=button)', () => {
      render(<ToolGroup messages={[thinking('t1')]} isActive={true} />)
      const entry = screen.getByTestId('tool-group-entry-t1')
      expect(entry).not.toHaveAttribute('tabindex')
      expect(entry).not.toHaveAttribute('role', 'button')
    })

    it('keyboard: Enter on a focused row toggles its detail without collapsing the group', () => {
      const messages = [
        tool('1', 'Bash', { toolInput: { command: 'ls' }, toolResult: 'a b c' }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      const row = screen.getByTestId('tool-group-entry-row-1')
      fireEvent.keyDown(row, { key: 'Enter' })
      expect(screen.getByTestId('tool-group-entry-detail-1')).toBeInTheDocument()
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
      fireEvent.keyDown(row, { key: 'Enter' })
      expect(screen.queryByTestId('tool-group-entry-detail-1')).not.toBeInTheDocument()
    })

    it('shows "(no result yet)" placeholder when expanding an entry that has not finished', () => {
      const messages = [tool('1', 'Bash', { toolInput: { command: 'sleep 5' } })]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const detail = screen.getByTestId('tool-group-entry-detail-1')
      expect(detail).toHaveTextContent('sleep 5')
      expect(detail).toHaveTextContent('(no result yet)')
    })

    // #4341 — in-flight streaming tools (e.g. Agent / Task) accumulate
    // chunks into `toolInputPartial` but `toolInput` stays empty until
    // the final delta arrives. Pre-fix the expanded detail showed
    // "(no input)" even though the buffer was filling — same UX gap
    // ToolBubble closed for the collapsed-summary path in #4081.
    describe('streaming input (#4341)', () => {
      it('renders toolInputPartial verbatim while toolInput is undefined', () => {
        const messages = [
          tool('1', 'Task', { toolInputPartial: '{"description":"Investigate' }),
        ]
        render(<ToolGroup messages={messages} isActive={true} />)
        fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
        const detail = screen.getByTestId('tool-group-entry-detail-1')
        expect(detail).toHaveTextContent('{"description":"Investigate')
        expect(detail).not.toHaveTextContent('(no input)')
        // Marks the panel as streaming so styling can hint "still
        // arriving" — same affordance ToolBubble uses via data-parsed.
        expect(detail).toHaveAttribute('data-streaming', 'true')
      })

      // #8251 — a running claude-sdk tool has no structured toolInput until its
      // result lands, but the single-shot sanitized tool_input_delta is already
      // in toolInputPartial: the COLLAPSED row must show its preview, as
      // ToolBubble's collapsed summary does (#4081).
      it('collapsed row previews a complete toolInputPartial while toolInput is undefined', () => {
        const messages = [
          tool('1', 'Bash', { toolInputPartial: '{"command":"sleep 12 && ls ."}' }),
        ]
        render(<ToolGroup messages={messages} isActive={true} />)
        expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('sleep 12 && ls .')
      })

      it('collapsed row does not leak a half-assembled partial buffer', () => {
        const messages = [
          tool('1', 'Bash', { toolInputPartial: '{"command":"sle' }),
        ]
        render(<ToolGroup messages={messages} isActive={true} />)
        expect(screen.getByTestId('tool-group-entry-1')).not.toHaveTextContent('sle')
      })

      it('pretty-prints toolInputPartial when the buffer is already complete JSON', () => {
        const messages = [
          tool('1', 'Task', { toolInputPartial: '{"command":"ls"}' }),
        ]
        render(<ToolGroup messages={messages} isActive={true} />)
        fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
        const detail = screen.getByTestId('tool-group-entry-detail-1')
        // Pretty-printed (two-space indent) when the partial happens
        // to be a complete JSON document — matches ToolBubble's
        // `tryParseCompleteJson` path.
        expect(detail).toHaveTextContent('"command": "ls"')
      })

      it('prefers structured toolInput when present, ignoring toolInputPartial', () => {
        // Once the final input lands, the structured render takes over —
        // the partial buffer becomes informational only and must not
        // override the canonical structured panel.
        const messages = [
          tool('1', 'Task', {
            toolInput: { command: 'ls -la' },
            toolInputPartial: '{"command":"ls', // stale half-buffer
          }),
        ]
        render(<ToolGroup messages={messages} isActive={true} />)
        fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
        const detail = screen.getByTestId('tool-group-entry-detail-1')
        expect(detail).toHaveTextContent('"command": "ls -la"')
        // The streaming attribute is only for the partial-only path.
        expect(detail).not.toHaveAttribute('data-streaming', 'true')
      })

      it('still shows "(no input)" when both toolInput and toolInputPartial are absent on a COMPLETED tool', () => {
        // Regression guard for the existing placeholder behavior — a
        // truly inputless tool that has finished still shows the final
        // placeholder (#7346's MUST-NOT-REGRESS positive control).
        const messages = [tool('1', 'Bash', { toolResult: '' })]
        render(<ToolGroup messages={messages} isActive={true} />)
        fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
        const detail = screen.getByTestId('tool-group-entry-detail-1')
        expect(detail).toHaveTextContent('(no input)')
      })

      it('still shows "(no input)" when toolInputPartial is an empty string on a COMPLETED tool', () => {
        // Empty-string partials must not flip the panel into the
        // streaming path — only content counts.
        const messages = [tool('1', 'Bash', { toolInputPartial: '', toolResult: '' })]
        render(<ToolGroup messages={messages} isActive={true} />)
        fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
        const detail = screen.getByTestId('tool-group-entry-detail-1')
        expect(detail).toHaveTextContent('(no input)')
        expect(detail).not.toHaveAttribute('data-streaming', 'true')
      })

      // #7346 — the copy fix (direction 3). Pre-fix this showed "(no input)"
      // for the ENTIRE in-flight window, which is a false statement: the
      // tool obviously has input, Chroxy just hasn't received it yet.
      // Mirrors the "(no result yet)" pending copy RESULT already used.
      it('shows "(input not received yet)" — not "(no input)" — when the tool has not finished and no input data has arrived', () => {
        const messages = [tool('1', 'Bash')]
        render(<ToolGroup messages={messages} isActive={true} />)
        fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
        const detail = screen.getByTestId('tool-group-entry-detail-1')
        expect(detail).toHaveTextContent('(input not received yet)')
        expect(detail).not.toHaveTextContent('(no input)')
      })

      it('mutant C4 guard: pending placeholder must not silently regress to the old "(no input)" copy', () => {
        // Direct pin on the exact placeholder string used for the pending
        // case, isolated from the "not '(no input)'" check above so a
        // mutant that reverts ToolGroup's inputPlaceholder ternary to the
        // literal '(no input)' fails HERE, legibly, rather than only via
        // a negative assertion.
        const messages = [tool('1', 'Read')]
        render(<ToolGroup messages={messages} isActive={true} />)
        fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
        const detail = screen.getByTestId('tool-group-entry-detail-1')
        expect(detail.textContent).toContain('(input not received yet)')
      })
    })

    // #4281: agent-review caught that the previous implementation made the
    // OUTER entry the click target, so a click inside the expanded detail
    // panel (e.g. selecting `<pre>` text to copy a Bash output) bubbled to
    // the outer onClick and collapsed the entry — same shape of bug as the
    // top-level #4279 one level deeper. Fix is row-as-button: only the
    // header row is interactive; the detail panel sits outside the button.
    it('clicking inside the expanded detail panel does NOT collapse the entry', () => {
      const messages = [
        tool('1', 'Bash', { toolInput: { command: 'ls' }, toolResult: 'a\nb\nc' }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      // Expand by clicking the header row, not the outer entry container.
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const detail = screen.getByTestId('tool-group-entry-detail-1')
      expect(detail).toBeInTheDocument()
      // Now click inside the detail panel as if selecting text. The detail
      // panel must NOT toggle the entry — only the row is the click target.
      fireEvent.click(detail)
      expect(screen.getByTestId('tool-group-entry-detail-1')).toBeInTheDocument()
    })
  })

  // ---------------------------------------------------------------------------
  // #6755 — tool-result images (computer-use screenshots, browser tools
  // returning base64 PNGs) render as thumbnails in the grouped entry's
  // detail panel, replacing the previous "Result: (no result)" placeholder
  // for the images-only case, with click-to-zoom into a full-resolution
  // lightbox. Mirrors the ToolBubble behavior (#6755) for the 2+-tool
  // grouped path.
  // ---------------------------------------------------------------------------
  describe('tool-result image rendering in the grouped entry detail (#6755)', () => {
    // Fixed-length tuple (not a bare array) so indexed access stays typed as
    // `ToolResultImage`, not `ToolResultImage | undefined`, under the
    // dashboard's `noUncheckedIndexedAccess` tsconfig.
    const image1: ToolResultImage = { mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' }
    const image2: ToolResultImage = { mediaType: 'image/png', data: 'ZmFrZS1zZWNvbmQtaW1hZ2U=' }
    const images: [ToolResultImage, ToolResultImage] = [image1, image2]

    it('renders an image thumbnail for an images-only result instead of "(no result)"', () => {
      const messages = [
        tool('1', 'screenshot', { toolResultImages: [image1] }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const detail = screen.getByTestId('tool-group-entry-detail-1')
      expect(detail).not.toHaveTextContent('(no result)')
      const grid = screen.getByTestId('tool-group-entry-images-1')
      expect(grid).toBeInTheDocument()
      const thumbBtn = screen.getByTestId('tool-group-entry-image-1-0')
      expect(thumbBtn.querySelector('img')).toHaveAttribute(
        'src',
        `data:${images[0].mediaType};base64,${images[0].data}`,
      )
      // The thumbnail opens the ImageLightbox modal — announce that to AT
      // (matches the dashboard's modal-trigger pattern).
      expect(thumbBtn).toHaveAttribute('aria-haspopup', 'dialog')
    })

    it('renders one thumbnail per image for a multi-image result', () => {
      const messages = [tool('1', 'screenshot', { toolResultImages: images })]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      expect(screen.getByTestId('tool-group-entry-image-1-0')).toBeInTheDocument()
      expect(screen.getByTestId('tool-group-entry-image-1-1')).toBeInTheDocument()
      // Every thumbnail in the grid is a modal trigger.
      expect(screen.getByTestId('tool-group-entry-image-1-0')).toHaveAttribute('aria-haspopup', 'dialog')
      expect(screen.getByTestId('tool-group-entry-image-1-1')).toHaveAttribute('aria-haspopup', 'dialog')
    })

    it('still shows the Result text section when a tool has both text and images', () => {
      const messages = [
        tool('1', 'Bash', { toolResult: 'saved screenshot', toolResultImages: [images[0]] }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const detail = screen.getByTestId('tool-group-entry-detail-1')
      expect(detail).toHaveTextContent('saved screenshot')
      expect(screen.getByTestId('tool-group-entry-images-1')).toBeInTheDocument()
    })

    it('still shows "(no result)" for a resolved empty-string result with no images (regression guard)', () => {
      const messages = [tool('1', 'Bash', { toolResult: '' })]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      expect(screen.getByTestId('tool-group-entry-detail-1')).toHaveTextContent('(no result)')
    })

    it('still shows "(no result yet)" for a pending tool with no images (regression guard)', () => {
      const messages = [tool('1', 'Bash', { toolInput: { command: 'sleep 5' } })]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      expect(screen.getByTestId('tool-group-entry-detail-1')).toHaveTextContent('(no result yet)')
    })

    it('opens the full-resolution lightbox on thumbnail click without collapsing the entry or group', () => {
      const messages = [tool('1', 'screenshot', { toolResultImages: [images[0]] })]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      expect(screen.queryByTestId('image-lightbox-img')).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId('tool-group-entry-image-1-0'))
      const lightboxImg = screen.getByTestId('image-lightbox-img')
      expect(lightboxImg).toHaveAttribute('src', `data:${images[0].mediaType};base64,${images[0].data}`)
      // Neither the entry nor the parent group collapsed.
      expect(screen.getByTestId('tool-group-entry-detail-1')).toBeInTheDocument()
      expect(screen.getByTestId('tool-group')).toHaveAttribute('aria-expanded', 'true')
    })

    it('dismisses the lightbox via its close button', () => {
      const messages = [tool('1', 'screenshot', { toolResultImages: [images[0]] })]
      render(<ToolGroup messages={messages} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      fireEvent.click(screen.getByTestId('tool-group-entry-image-1-0'))
      expect(screen.getByTestId('image-lightbox-img')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Close image' }))
      expect(screen.queryByTestId('image-lightbox-img')).not.toBeInTheDocument()
    })
  })

  // #4259 — input summary derivation must route through the shared
  // `@chroxy/store-core` helper (single source of truth for the
  // command → file_path → path → description priority), so a tweak to
  // the priority order or fallback semantics in store-core propagates
  // here automatically. These checks pin the observable behaviour of
  // the shared helper at the dashboard surface — they fail if a future
  // contributor reintroduces a local copy whose semantics drift.
  describe('input summary uses shared getInputSummary (#4259)', () => {
    it('prefers command over file_path/path/description', () => {
      const messages = [
        tool('1', 'Bash', {
          toolInput: {
            command: 'ls -la',
            file_path: '/etc/hosts',
            path: '/tmp',
            description: 'list',
          },
        }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      const entry = screen.getByTestId('tool-group-entry-1')
      expect(entry).toHaveTextContent('ls -la')
      expect(entry).not.toHaveTextContent('/etc/hosts')
      expect(entry).not.toHaveTextContent('/tmp')
      expect(entry).not.toHaveTextContent('list')
    })

    it('falls through to file_path, then path, then description', () => {
      const messages = [
        tool('1', 'Read', { toolInput: { file_path: '/etc/hosts' } }),
        tool('2', 'Glob', { toolInput: { path: '/tmp' } }),
        tool('3', 'Task', { toolInput: { description: 'investigate' } }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      expect(screen.getByTestId('tool-group-entry-1')).toHaveTextContent('/etc/hosts')
      expect(screen.getByTestId('tool-group-entry-2')).toHaveTextContent('/tmp')
      expect(screen.getByTestId('tool-group-entry-3')).toHaveTextContent('investigate')
    })

    it('truncates a long string-shaped command to 100 chars', () => {
      const long = 'x'.repeat(200)
      const messages = [tool('1', 'Bash', { toolInput: { command: long } })]
      render(<ToolGroup messages={messages} isActive={true} />)
      const input = screen
        .getByTestId('tool-group-entry-1')
        .querySelector('.tool-group-entry-input')
      expect(input?.textContent).toHaveLength(100)
    })
  })

  // #4282 — pre-fix, the outer .tool-group div carried role="button" +
  // tabIndex=0 AND every .tool-group-entry-row also carried role="button"
  // + tabIndex=0. WAI-ARIA disallows nesting interactive elements: NVDA /
  // VoiceOver behaviour with a button-inside-a-button is undefined and AT
  // may surface only the outer button, or read both and confuse the user.
  // The fix moves the group's toggle onto a real <button> header that is
  // a SIBLING of the entry rows rather than an ancestor — so no
  // interactive element is nested inside another interactive element.
  describe('no nested interactive elements (#4282)', () => {
    it('the outer .tool-group container is not interactive', () => {
      const messages = [tool('1', 'Bash', { toolInput: { command: 'ls' } })]
      render(<ToolGroup messages={messages} isActive={true} />)
      const group = screen.getByTestId('tool-group')
      // Plain <div>, not a <button>, and no role="button" / tabindex.
      expect(group.tagName).toBe('DIV')
      expect(group).not.toHaveAttribute('role', 'button')
      expect(group).not.toHaveAttribute('tabindex')
    })

    it('the header is a real <button>, sibling of the entry list', () => {
      const messages = [tool('1', 'Bash', { toolInput: { command: 'ls' } })]
      render(<ToolGroup messages={messages} isActive={true} />)
      const header = screen.getByTestId('tool-group-header')
      const list = screen.getByTestId('tool-group-list')
      expect(header.tagName).toBe('BUTTON')
      // Same parent => the header and the entry list are siblings, not
      // ancestor/descendant.
      expect(header.parentElement).toBe(list.parentElement)
      // The entry list must not contain the header (and vice versa).
      expect(list.contains(header)).toBe(false)
      expect(header.contains(list)).toBe(false)
    })

    it('no interactive element is nested inside another interactive element', () => {
      // Exercise the worst-case shape: an expanded group with multiple
      // tool entries, each row interactive. Pre-fix every row sat inside
      // the outer role="button" container — a nested-interactive
      // violation per entry.
      const messages = [
        tool('1', 'Bash', { toolInput: { command: 'ls' } }),
        tool('2', 'Read', { toolInput: { file_path: '/etc/hosts' } }),
        tool('3', 'Write', { toolInput: { file_path: '/tmp/x' } }),
      ]
      render(<ToolGroup messages={messages} isActive={true} />)
      const interactives = Array.from(
        document.querySelectorAll(
          'button, [role="button"], a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      )
      // Sanity check — we should have found the header button + one row
      // per tool entry (3 rows).
      expect(interactives.length).toBeGreaterThanOrEqual(4)
      for (const a of interactives) {
        for (const b of interactives) {
          if (a === b) continue
          // No interactive element may be contained by another
          // interactive element.
          expect(a.contains(b)).toBe(false)
        }
      }
    })
  })

  // #6810 -- same contract as ToolBubble: downscaled thumbnails, full-res
  // lightbox, capped eager render.
  describe('downscaled tool-result thumbnails in the grouped entry (#6810)', () => {
    let stubs: ThumbnailStubs
    afterEach(() => { stubs?.restore() })
    const mk = (n: number): ToolResultImage[] =>
      Array.from({ length: n }, (_, i) => ({ mediaType: 'image/png', data: btoa(`shot-${i}`) }))

    it('thumbnail src is the downscaled URL once available; the lightbox gets the full data URI', async () => {
      stubs = installThumbnailStubs()
      const images = mk(2)
      render(<ToolGroup messages={[tool('1', 'screenshot', { toolResultImages: images })]} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      const thumb = screen.getByTestId('tool-group-entry-image-1-1').querySelector('img')!
      await waitFor(() => expect(thumb).toHaveAttribute('src', 'data:image/webp;base64,THUMB2'))
      fireEvent.click(screen.getByTestId('tool-group-entry-image-1-1'))
      expect(screen.getByTestId('image-lightbox-img')).toHaveAttribute(
        'src',
        `data:${images[1]!.mediaType};base64,${images[1]!.data}`,
      )
    })

    it('caps eagerly decoded thumbnails and reveals the rest on request', async () => {
      stubs = installThumbnailStubs()
      const total = INITIAL_THUMBNAIL_LIMIT + 3
      render(<ToolGroup messages={[tool('1', 'screenshot', { toolResultImages: mk(total) })]} isActive={true} />)
      fireEvent.click(screen.getByTestId('tool-group-entry-row-1'))
      await waitFor(() => expect(stubs.created).toHaveLength(INITIAL_THUMBNAIL_LIMIT))
      expect(stubs.createImageBitmap).toHaveBeenCalledTimes(INITIAL_THUMBNAIL_LIMIT)
      // The section label still counts every image, not just the visible ones.
      expect(screen.getByText(`Images (${total})`)).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('tool-group-entry-images-1-more'))
      expect(screen.getByTestId(`tool-group-entry-image-1-${total - 1}`)).toBeInTheDocument()
      await waitFor(() => expect(stubs.created).toHaveLength(total))
    })
  })
})
