/**
 * PermissionPrompt + PlanApproval tests (#1157)
 *
 * Resolved-decision persistence (#2833) and Allow-for-Session (#2834)
 * coverage lives at the bottom of this file.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'
import { PermissionPrompt } from './PermissionPrompt'
import { PlanApproval } from './PlanApproval'
import { PermissionOutcomeRecord } from './PermissionOutcomeRecord'
import type { PermissionDecision } from '../store/types'

// Mock the store so the component can read `resolvedPermissions[requestId]`
// (#2833), the exported `isRuleEligibleTool` helper (#2834), and the
// `isRuleEligibleProvider` helper (#3072) without booting the full Zustand
// store in a unit test. Default mock state simulates an active claude-sdk
// session so the existing #2834 tests continue to see "Allow for Session".
type MockStore = {
  resolvedPermissions: Record<string, PermissionDecision>
  activeSessionId: string | null
  sessions: { sessionId: string; provider?: string }[]
  availableProviders: { name: string; capabilities?: { sessionRules?: boolean; denyReason?: boolean } }[]
  connectionPhase: string
  // #6773 — the command-edit + write-review affordances read these; default
  // undefined (ide off) so existing tests render neither and stay unchanged.
  serverCapabilities?: { ide?: boolean }
  permissionInputs?: Record<string, { found: boolean; input?: Record<string, unknown> }>
  requestPermissionInput?: (requestId: string) => void
  // #7353 — expired-prompt dismissal lives in the store. The mock is not
  // reactive, so tests that dismiss re-render explicitly after the action.
  dismissedExpiredPermissions?: Record<string, true>
  dismissExpiredPermission?: (requestId: string) => void
}
const DEFAULT_MOCK_STORE: MockStore = {
  resolvedPermissions: {},
  activeSessionId: 's1',
  sessions: [{ sessionId: 's1', provider: 'claude-sdk' }],
  // #6888 — claude-sdk is a deny-reason-honoring provider (in-process
  // PermissionManager forwards the reason as the tool's denial message), so
  // the default mock keeps every pre-existing deny-reason test rendering the
  // textarea unchanged.
  availableProviders: [{ name: 'claude-sdk', capabilities: { sessionRules: true, denyReason: true } }],
  // #5699 — answer buttons gate on connected; default the mock to connected so
  // the existing button-interaction tests keep working.
  connectionPhase: 'connected',
}
let mockStoreState: MockStore = { ...DEFAULT_MOCK_STORE }
const mockDismissExpiredPermission = vi.fn((requestId: string) => {
  mockStoreState = {
    ...mockStoreState,
    dismissedExpiredPermissions: { ...mockStoreState.dismissedExpiredPermissions, [requestId]: true },
  }
})
function resetMockStore() {
  mockDismissExpiredPermission.mockClear()
  mockStoreState = {
    ...DEFAULT_MOCK_STORE,
    dismissExpiredPermission: mockDismissExpiredPermission,
    sessions: [...DEFAULT_MOCK_STORE.sessions],
    availableProviders: [...DEFAULT_MOCK_STORE.availableProviders],
  }
}
vi.mock('../store/connection', () => ({
  useConnectionStore: <T,>(selector: (s: MockStore) => T): T => selector(mockStoreState),
  isRuleEligibleTool: (tool: string) =>
    new Set(['Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep']).has(tool),
  isRuleEligibleProvider: (
    provider: string | null | undefined,
    available: { name: string; capabilities?: { sessionRules?: boolean } }[],
  ) => {
    if (!provider) return false
    return available.find((p) => p.name === provider)?.capabilities?.sessionRules === true
  },
  // #6888 — mirrors the real isDenyReasonHonoredProvider: fails closed (false)
  // for an unknown provider or a provider whose capability isn't exactly true.
  isDenyReasonHonoredProvider: (
    provider: string | null | undefined,
    available: { name: string; capabilities?: { denyReason?: boolean } }[],
  ) => {
    if (!provider) return false
    return available.find((p) => p.name === provider)?.capabilities?.denyReason === true
  },
  // #6773 — mirrors the real store's wire ceiling for the deny-reason textarea's
  // `maxLength` (protocol's `PermissionResponseSchema.reason: z.string().max(2000)`).
  DENY_REASON_MAX_LENGTH: 2000,
}))

afterEach(() => {
  cleanup()
  resetMockStore()
})

describe('PermissionPrompt action layout (#8587)', () => {
  it('gives every decision a 44x44 floor and wraps the action row', () => {
    const style = document.createElement('style')
    style.textContent = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf-8')
    document.head.appendChild(style)

    try {
      render(
        <PermissionPrompt
          requestId="req-targets"
          tool="Write"
          description="write the file"
          remainingMs={60000}
          onRespond={vi.fn()}
        />
      )

      const row = document.querySelector('.perm-buttons')
      expect(row, 'permission action row did not render').not.toBeNull()
      const actions = Array.from(row!.querySelectorAll('button'))
      expect(actions.map((button) => button.textContent?.trim())).toEqual([
        'Allow',
        'Allow for Session',
        'Always allow',
        'Deny',
      ])
      expect(getComputedStyle(row!).flexWrap).toBe('wrap')

      for (const action of actions) {
        const computed = getComputedStyle(action)
        const minWidth = Number.parseFloat(computed.minWidth)
        const minHeight = Number.parseFloat(computed.minHeight)
        expect(
          minWidth >= 44,
          `${action.textContent}: min-width resolved to ${JSON.stringify(computed.minWidth)}`,
        ).toBe(true)
        expect(
          minHeight >= 44,
          `${action.textContent}: min-height resolved to ${JSON.stringify(computed.minHeight)}`,
        ).toBe(true)
        expect(computed.maxWidth).toBe('100%')
        expect(computed.whiteSpace).toBe('normal')
      }
    } finally {
      style.remove()
    }
  })
})

describe('PermissionPrompt card consistency (#8230)', () => {
  const renderTool = (tool: string) =>
    render(
      <PermissionPrompt requestId={`req-${tool}`} tool={tool} description="do it" remainingMs={119000} onRespond={vi.fn()} />
    )

  it('explains why a Bash card has no session / always-allow options', () => {
    renderTool('Bash')
    expect(screen.queryByTestId('btn-allow-session')).not.toBeInTheDocument()
    expect(screen.getByTestId('perm-no-session-reason')).toHaveTextContent(
      "Session-wide approval isn't offered for shell commands."
    )
  })

  it('shows no withheld-reason where session approval is offered', () => {
    renderTool('Write')
    expect(screen.getByTestId('btn-allow-session')).toBeInTheDocument()
    expect(screen.queryByTestId('perm-no-session-reason')).not.toBeInTheDocument()
  })

  it('labels the countdown and states what happens at zero', () => {
    renderTool('Bash')
    const countdown = screen.getByTestId('perm-countdown')
    expect(countdown).toHaveTextContent('Expires in 1:59')
    expect(countdown).toHaveAttribute('aria-label', expect.stringContaining('can no longer be approved'))
  })

  it('uses a short placeholder that fits the note field', () => {
    renderTool('Bash')
    expect(screen.getByTestId('perm-deny-reason')).toHaveAttribute('placeholder', 'Optional note, sent with Deny')
  })

  // Real layout (Bash vs Write measured at 1280 and 375 in a browser) is covered by
  // the dashboard smoke record; jsdom has no layout, so these pin the RULES that
  // make the widths equal: live cards get a definite width, and the shrink-wrapped
  // `.msg-row` that holds one gets a definite width too (a % of a shrink-wrapped
  // row is what made the cards differ).
  const LIVE = '.permission-prompt:not(.answered):not(.permission-prompt-dropped):not(.perm-record-expandable)'
  const css = () => fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf-8')
  const block = (css: string, selector: string) => {
    const i = css.indexOf(`${selector} {`)
    expect(i, `no rule for ${selector}`).toBeGreaterThan(-1)
    return css.slice(i, css.indexOf('}', i))
  }

  it('sizes the row that holds a live card, and the live card, definitely', () => {
    const c = css()
    expect(block(c, LIVE)).toMatch(/width:\s*85%/)
    expect(block(c, `.msg-row:has(${LIVE.slice(0)})`)).toMatch(/width:\s*88%/)
    expect(block(c, `.msg-row ${LIVE}`)).toMatch(/flex:\s*1 1 0/)
    // the base rule must not carry a width (it would hit compact records too)
    expect(block(c, '.permission-prompt')).not.toMatch(/(?<!-)\bwidth:/)
  })

  it('applies the fixed width to Bash and Write cards alike', () => {
    const style = document.createElement('style')
    style.textContent = css()
    document.head.appendChild(style)
    try {
      const widths = ['Bash', 'Write'].map((tool) => {
        const { unmount } = renderTool(tool)
        const card = screen.getByTestId('permission-prompt')
        expect(card.matches(LIVE)).toBe(true)
        const w = getComputedStyle(card).width
        unmount()
        return w
      })
      expect(widths[0]).toBe('85%')
      expect(widths[1]).toBe(widths[0])
    } finally {
      style.remove()
    }
  })

  it('does not give a dropped / outcome record the fixed width', () => {
    const style = document.createElement('style')
    style.textContent = css()
    document.head.appendChild(style)
    try {
      render(<PermissionOutcomeRecord requestId="r1" tool="Bash" description="mkdir x" outcome="expired" />)
      const rec = screen.getByTestId('perm-dropped-record')
      expect(rec.matches(LIVE)).toBe(false)
      expect(getComputedStyle(rec).width).not.toBe('85%')
    } finally {
      style.remove()
    }
  })

  it('wraps a long unbroken description inside the fixed width', () => {
    expect(block(css(), '.perm-desc')).toMatch(/overflow-wrap:\s*anywhere/)
  })

  describe('session-approval reason follows the same condition as the buttons', () => {
    const none = () => expect(screen.queryByTestId('perm-no-session-reason')).not.toBeInTheDocument()
    it('names the provider when a rule-eligible tool lacks provider support', () => {
      mockStoreState.availableProviders = [{ name: 'claude-sdk', capabilities: { sessionRules: false } }]
      renderTool('Write')
      expect(screen.queryByTestId('btn-allow-session')).not.toBeInTheDocument()
      expect(screen.getByTestId('perm-no-session-reason')).toHaveTextContent(
        "This provider doesn't support session-wide approval."
      )
    })
    it('uses the generic tool wording for other non-eligible tools', () => {
      renderTool('WebFetch')
      expect(screen.getByTestId('perm-no-session-reason')).toHaveTextContent("isn't offered for this tool")
    })
    it.each(['AskUserQuestion', 'mcp_spawn', 'dev_preview'])('shows no reason on %s cards', (tool) => {
      renderTool(tool)
      none()
    })
    it('shows no reason once the card is answered or expired', () => {
      render(<PermissionPrompt requestId="rx" tool="Bash" description="d" remainingMs={0} onRespond={vi.fn()} />)
      none()
    })
  })
})

describe('PermissionPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // #5731 (a11y): the prompt auto-denies on timeout, so a screen-reader user
  // must hear it the moment it appears — it's an assertive alertdialog with an
  // accessible name + description association.
  it('is an assertive alertdialog with an accessible name and description (#5731)', () => {
    render(
      <PermissionPrompt
        requestId="req-a11y"
        tool="Write"
        description="write the file"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    const prompt = screen.getByTestId('permission-prompt')
    expect(prompt).toHaveAttribute('role', 'alertdialog')
    expect(prompt).toHaveAttribute('aria-live', 'assertive')
    expect(prompt.getAttribute('aria-label')).toMatch(/permission request/i)
    // The description is associated for SR context.
    expect(prompt).toHaveAttribute('aria-describedby', 'perm-desc-req-a11y')
    const descEl = document.getElementById('perm-desc-req-a11y')
    expect(descEl).toBeInTheDocument()
    // #7365 review (S1) — a valid focus target for
    // PermissionExpiredSummary's jump link: without `tabIndex={-1}`, a plain
    // `div` is not focusable and `.focus()` silently no-ops for keyboard /
    // screen-reader users (only the scroll would land).
    expect(descEl).toHaveAttribute('tabIndex', '-1')
    // The 1s countdown is muted so the assertive region announces the request
    // ONCE on appearance, not re-announcing the ticking time every second.
    expect(screen.getByTestId('perm-countdown')).toHaveAttribute('aria-live', 'off')
  })

  it('renders tool name and description', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="Write to /tmp/file.txt"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByText('Write')).toBeInTheDocument()
    expect(screen.getByText(/Write to \/tmp\/file.txt/)).toBeInTheDocument()
  })

  it('renders the session-origin badge when sessionLabel is provided (#5667)', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="Run command"
        remainingMs={60000}
        onRespond={vi.fn()}
        sessionLabel="ltl · claude-cli"
      />
    )
    const badge = screen.getByTestId('perm-session')
    expect(badge).toHaveTextContent('ltl · claude-cli')
    expect(badge).toHaveAttribute('title', 'Requested by ltl · claude-cli')
  })

  it('omits the session badge when no sessionLabel is provided', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="Run command"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('perm-session')).not.toBeInTheDocument()
  })

  // #7974 — the permission floor (#7971) forced this prompt to a human; the card
  // says so. Only `true` shows the marker: `false` and absent (an older server)
  // render nothing.
  it('shows a protected-path marker when floored is true (#7974)', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description=".git/hooks/pre-commit"
        remainingMs={60000}
        onRespond={vi.fn()}
        floored
      />
    )
    const marker = screen.getByTestId('perm-floored')
    expect(marker).toHaveTextContent('Protected path')
    expect(marker.getAttribute('title')).toMatch(/human/i)
    expect(marker).toHaveAttribute('role', 'note')
    expect(marker.getAttribute('aria-label')).toMatch(/human/i)
  })

  it.each([
    ['false', false],
    ['absent', undefined],
  ])('omits the protected-path marker when floored is %s (#7974)', (_label, floored) => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="src/index.js"
        remainingMs={60000}
        onRespond={vi.fn()}
        floored={floored}
      />
    )
    expect(screen.queryByTestId('perm-floored')).not.toBeInTheDocument()
  })

  it('shows countdown timer', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="Run command"
        remainingMs={90000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-countdown')).toHaveTextContent('1:30')
  })

  it('updates countdown every second', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="Run command"
        remainingMs={5000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-countdown')).toHaveTextContent('0:05')
    act(() => { vi.advanceTimersByTime(2000) })
    expect(screen.getByTestId('perm-countdown')).toHaveTextContent('0:03')
  })

  it('shows urgent class when <=30s remaining', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={25000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-countdown')).toHaveClass('urgent')
  })

  it('shows expired state when timer reaches 0', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={2000}
        onRespond={vi.fn()}
      />
    )
    act(() => { vi.advanceTimersByTime(3000) })
    // #8229: the expiry is stated ONCE, by perm-expired-info; the countdown goes away.
    expect(screen.queryByTestId('perm-countdown')).not.toBeInTheDocument()
    expect(screen.getByTestId('perm-expired-info')).toBeInTheDocument()
  })

  it('states the expiry exactly once, provider-neutrally (#8229)', () => {
    const { container } = render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description={'git commit -m wip\n(Expired \u2014 this permission was already handled or timed out)'}
        remainingMs={0}
        onRespond={vi.fn()}
      />
    )
    const text = container.textContent ?? ''
    expect(/Timed out/.test(text), 'no "Timed out" label').toBe(false)
    expect(/already handled/.test(text), 'no appended (Expired ...) note').toBe(false)
    expect(/Claude/.test(text), 'provider-neutral').toBe(false)
    expect(/continu/i.test(text), 'says nothing about the turn continuing').toBe(false)
    expect((text.match(/expired/gi) ?? []).length, 'one expiry statement').toBe(1)
    const info = screen.getByTestId('perm-expired-info')
    // inside the card's own assertive live region -- no nested status role
    expect(info.closest('[aria-live="assertive"]')).not.toBeNull()
    expect(info.getAttribute('role')).toBeNull()
    expect(info).toHaveTextContent('Permission expired — this request was not approved')
    expect(screen.getByTestId('permission-prompt')).toHaveTextContent('git commit -m wip')
  })

  it('hides buttons when expired and shows expired info', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={2000}
        onRespond={onRespond}
      />
    )
    expect(screen.getByText('Allow')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.queryByText('Allow')).not.toBeInTheDocument()
    expect(screen.queryByText('Deny')).not.toBeInTheDocument()
    expect(screen.getByTestId('perm-expired-info')).toBeInTheDocument()
    expect(screen.getByText(/Permission expired/)).toBeInTheDocument()
    expect(screen.getByText('Dismiss')).toBeInTheDocument()
  })

  // #7353: Dismiss clears the interactive affordance, never the history. The
  // old behaviour (card removed outright) erased the only record of a dropped
  // tool call; it now collapses to a compact line with no controls.
  it('collapses to a compact dropped-tool record when Dismiss is clicked after expiry (#7353)', () => {
    const onRespond = vi.fn()
    const props = {
      requestId: 'req-1',
      tool: 'Bash',
      description: 'Commit the restructured fix',
      remainingMs: 2000,
      onRespond,
    }
    const { rerender } = render(<PermissionPrompt {...props} />)
    act(() => { vi.advanceTimersByTime(3000) })
    fireEvent.click(screen.getByText('Dismiss'))
    // The click routes to the store action (and never answers the permission).
    expect(mockDismissExpiredPermission).toHaveBeenCalledWith('req-1')
    expect(onRespond).not.toHaveBeenCalled()

    rerender(<PermissionPrompt {...props} />)
    const record = screen.getByTestId('perm-dropped-record')
    expect(record).toHaveTextContent('Permission expired')
    expect(record).toHaveTextContent('Bash')
    expect(record).toHaveTextContent('Commit the restructured fix')
    expect(record).toHaveTextContent('dropped')
    // No interactive affordance survives: no buttons at all, no countdown, no
    // Dismiss, no expired-info row.
    expect(record.querySelectorAll('button')).toHaveLength(0)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('perm-countdown')).not.toBeInTheDocument()
    expect(screen.queryByTestId('perm-expired-info')).not.toBeInTheDocument()
    expect(screen.queryByText('Dismiss')).not.toBeInTheDocument()
  })

  it('keeps the perm-desc anchor on the dropped record so the summary jump link still lands (#7353)', () => {
    mockStoreState = { ...mockStoreState, dismissedExpiredPermissions: { 'req-1': true } }
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="run it"
        remainingMs={0}
        onRespond={vi.fn()}
      />
    )
    const anchor = document.getElementById('perm-desc-req-1')
    expect(anchor).not.toBeNull()
    expect(anchor?.getAttribute('tabindex')).toBe('-1')
  })

  it('shows the dropped record straight away when a dismissed prompt remounts (#7353)', () => {
    mockStoreState = { ...mockStoreState, dismissedExpiredPermissions: { 'req-1': true } }
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="write the file"
        remainingMs={0}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-dropped-record')).toBeInTheDocument()
    expect(screen.queryByTestId('permission-prompt')).not.toBeInTheDocument()
  })

  it('strips the appended "(Expired …)" note from the dropped record (#7353)', () => {
    mockStoreState = { ...mockStoreState, dismissedExpiredPermissions: { 'req-1': true } }
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description={'git commit -m wip\n(Expired — this permission was already handled or timed out)'}
        remainingMs={0}
        onRespond={vi.fn()}
      />
    )
    const record = screen.getByTestId('perm-dropped-record')
    expect(record).toHaveTextContent('git commit -m wip')
    expect(record).not.toHaveTextContent('(Expired')
  })

  it('does not collapse a dismissed id that is not expired (dismissal only applies to the expired state) (#7353)', () => {
    mockStoreState = { ...mockStoreState, dismissedExpiredPermissions: { 'req-1': true } }
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="still live"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('perm-dropped-record')).not.toBeInTheDocument()
    expect(screen.getByText('Allow')).toBeInTheDocument()
  })

  it('shows expired immediately when remainingMs is 0', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={0}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('perm-countdown')).not.toBeInTheDocument()
    expect(screen.getByTestId('perm-expired-info')).toBeInTheDocument()
  })

  // #3619: countdown math uses `performance.now()` so a wall-clock jump
  // (NTP sync, manual clock change) does not visibly skew the rendered
  // remaining time. Render with a normal clock, advance one tick, then
  // jump `Date.now` forward by an hour while leaving `performance.now`
  // (driven by fake timers) to advance normally. The countdown should
  // continue ticking second-by-second, not snap to "Timed out".
  it('countdown is unaffected by Date.now wall-clock jump (#3619)', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="Run command"
        remainingMs={10000}
        onRespond={vi.fn()}
      />,
    )
    expect(screen.getByTestId('perm-countdown')).toHaveTextContent('0:10')
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByTestId('perm-countdown')).toHaveTextContent('0:09')

    const realDateNow = Date.now
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + 60 * 60 * 1000)
    try {
      act(() => { vi.advanceTimersByTime(1000) })
      // Wall-clock jumped by an hour; monotonic clock advanced by 1s.
      // Countdown must follow the monotonic clock (0:08), not snap to
      // expired (0:00 / the expired state).
      expect(screen.getByTestId('perm-countdown')).toHaveTextContent('0:08')
    } finally {
      dateNowSpy.mockRestore()
    }
  })

  it('calls onRespond with allow when Allow clicked', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    fireEvent.click(screen.getByText('Allow'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allow', null) // #6543: editedInput 3rd arg (null — no review active)
  })

  it('calls onRespond with deny when Deny clicked', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    fireEvent.click(screen.getByText('Deny'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'deny', null) // #6543: editedInput 3rd arg (null on deny)
  })

  it('shows answered state after response (#2833 — driven by store)', () => {
    // After the parent writes the decision to `resolvedPermissions`, the
    // component re-renders with the answered UI. We simulate that by
    // mutating the mock store inside onRespond — in production this is
    // handled by `sendPermissionResponse -> markPermissionResolved`.
    const onRespond = vi.fn((reqId: string, decision: PermissionDecision) => {
      mockStoreState.resolvedPermissions = { ...mockStoreState.resolvedPermissions, [reqId]: decision }
    })
    const { rerender } = render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    fireEvent.click(screen.getByText('Allow'))
    // Force re-render to pick up the store mutation (vitest mock doesn't
    // trigger Zustand's subscribe).
    rerender(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    expect(screen.getByText('Allowed')).toBeInTheDocument()
  })

  // #2852: double-click / key-repeat race
  it('ignores a second Allow click while first is in flight (#2852)', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    const allow = screen.getByText('Allow')
    fireEvent.click(allow)
    fireEvent.click(allow)
    fireEvent.click(allow)
    expect(onRespond).toHaveBeenCalledTimes(1)
  })

  it('ignores Deny click after Allow click fires (#2852)', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    fireEvent.click(screen.getByText('Allow'))
    fireEvent.click(screen.getByText('Deny'))
    expect(onRespond).toHaveBeenCalledTimes(1)
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allow', null) // #6543: editedInput 3rd arg (null — no review active)
  })

  it('disables all action buttons after first click (#2852)', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    fireEvent.click(screen.getByText('Allow'))
    // Before the store re-renders with an 'answered' state, the buttons are
    // still rendered — they should be disabled to block further input.
    const allow = screen.queryByText('Allow') as HTMLButtonElement | null
    const deny = screen.queryByText('Deny') as HTMLButtonElement | null
    const allowSession = screen.queryByText('Allow for Session') as HTMLButtonElement | null
    if (allow) expect(allow.disabled).toBe(true)
    if (deny) expect(deny.disabled).toBe(true)
    if (allowSession) expect(allowSession.disabled).toBe(true)
  })

  // #5699 — when disconnected, answering is refused store-side; the buttons must
  // disable + a hint must explain why, so a tap isn't a silent no-op.
  it('disables the answer buttons and shows a hint when disconnected (#5699)', () => {
    mockStoreState.connectionPhase = 'reconnecting'
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-disc"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    const allow = screen.getByText('Allow') as HTMLButtonElement
    const deny = screen.getByText('Deny') as HTMLButtonElement
    expect(allow.disabled).toBe(true)
    expect(deny.disabled).toBe(true)
    expect(screen.getByTestId('perm-disconnected-hint')).toBeInTheDocument()
    // A click on the disabled button does not fire onRespond.
    fireEvent.click(allow)
    expect(onRespond).not.toHaveBeenCalled()
  })

  // #5699 (review): the keyboard shortcuts must ALSO be gated. A disconnected
  // keypress that reached respond() would latch `submitting` and wedge the prompt
})

// ---------------------------------------------------------------------------
// Integration: Modal + PermissionPrompt Escape interaction (#1241)
// ---------------------------------------------------------------------------
describe('PlanApproval', () => {
  it('renders plan content', () => {
    render(
      <PlanApproval
        planHtml="## My Plan\n\n- Step 1\n- Step 2"
        onApprove={vi.fn()}
        onFeedback={vi.fn()}
      />
    )
    expect(screen.getByTestId('plan-approval')).toBeInTheDocument()
    expect(screen.getByTestId('plan-content')).toBeInTheDocument()
  })

  it('calls onApprove when Approve clicked', () => {
    const onApprove = vi.fn()
    render(
      <PlanApproval
        planHtml="Plan text"
        onApprove={onApprove}
        onFeedback={vi.fn()}
      />
    )
    fireEvent.click(screen.getByText('Approve'))
    expect(onApprove).toHaveBeenCalled()
  })

  it('calls onFeedback when Feedback clicked', () => {
    const onFeedback = vi.fn()
    render(
      <PlanApproval
        planHtml="Plan text"
        onApprove={vi.fn()}
        onFeedback={onFeedback}
      />
    )
    fireEvent.click(screen.getByText('Feedback'))
    expect(onFeedback).toHaveBeenCalled()
  })

  it('does not render when no plan', () => {
    const { container } = render(
      <PlanApproval
        planHtml=""
        onApprove={vi.fn()}
        onFeedback={vi.fn()}
      />
    )
    expect(container.querySelector('[data-testid="plan-approval"]')).not.toBeInTheDocument()
  })

  // #6774 — combined "approve + auto-accept edits" action.
  it('renders the "Approve & auto-accept edits" button when showAcceptEdits is set', () => {
    render(
      <PlanApproval
        planHtml="Plan text"
        onApprove={vi.fn()}
        onFeedback={vi.fn()}
        onApproveAcceptEdits={vi.fn()}
        showAcceptEdits
      />
    )
    expect(screen.getByTestId('btn-plan-approve-accept-edits')).toBeInTheDocument()
    // The plain Approve button remains available (AC: plain Approve unchanged).
    expect(screen.getByText('Approve')).toBeInTheDocument()
  })

  it('calls onApproveAcceptEdits when the combined button is clicked (#6774)', () => {
    const onApproveAcceptEdits = vi.fn()
    const onApprove = vi.fn()
    render(
      <PlanApproval
        planHtml="Plan text"
        onApprove={onApprove}
        onFeedback={vi.fn()}
        onApproveAcceptEdits={onApproveAcceptEdits}
        showAcceptEdits
      />
    )
    fireEvent.click(screen.getByTestId('btn-plan-approve-accept-edits'))
    expect(onApproveAcceptEdits).toHaveBeenCalledTimes(1)
    // The combined action does NOT also fire the plain approve callback.
    expect(onApprove).not.toHaveBeenCalled()
  })

  it('hides the combined button when showAcceptEdits is false (provider lacks mode switch)', () => {
    render(
      <PlanApproval
        planHtml="Plan text"
        onApprove={vi.fn()}
        onFeedback={vi.fn()}
        onApproveAcceptEdits={vi.fn()}
        showAcceptEdits={false}
      />
    )
    expect(screen.queryByTestId('btn-plan-approve-accept-edits')).not.toBeInTheDocument()
    // Plain Approve / Feedback still render.
    expect(screen.getByText('Approve')).toBeInTheDocument()
    expect(screen.getByText('Feedback')).toBeInTheDocument()
  })

  it('hides the combined button when no onApproveAcceptEdits handler is wired', () => {
    render(
      <PlanApproval
        planHtml="Plan text"
        onApprove={vi.fn()}
        onFeedback={vi.fn()}
        showAcceptEdits
      />
    )
    expect(screen.queryByTestId('btn-plan-approve-accept-edits')).not.toBeInTheDocument()
  })
})

// ---------------------------------------------------------------------------
// Resolved-decision persistence across remounts (#2833)
// ---------------------------------------------------------------------------
describe('PermissionPrompt — resolved state from store (#2833)', () => {
  beforeEach(() => {
    resetMockStore()
  })

  it('shows answered state when resolvedPermissions has the requestId', () => {
    mockStoreState.resolvedPermissions = { 'req-remount': 'allow' }
    render(
      <PermissionPrompt
        requestId="req-remount"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-answer')).toHaveTextContent('Allowed')
    expect(screen.queryByText('Allow')).not.toBeInTheDocument()
    expect(screen.queryByText('Deny')).not.toBeInTheDocument()
  })

  it('shows "Denied" when the store records a deny decision', () => {
    mockStoreState.resolvedPermissions = { 'req-remount': 'deny' }
    render(
      <PermissionPrompt
        requestId="req-remount"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-answer')).toHaveTextContent('Denied')
  })

  it('shows "Allowed for session" when the store records allowSession', () => {
    mockStoreState.resolvedPermissions = { 'req-remount': 'allowSession' }
    render(
      <PermissionPrompt
        requestId="req-remount"
        tool="Read"
        description="test"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-answer')).toHaveTextContent('Allowed for session')
  })

  it('ignores clicks once resolved in the store (prevents double-send)', () => {
    mockStoreState.resolvedPermissions = { 'req-1': 'allow' }
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    // Buttons are not rendered — nothing to click, onRespond never fires.
    expect(screen.queryByText('Allow')).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'y', metaKey: true })
    expect(onRespond).not.toHaveBeenCalled()
  })

  it('remount with resolved state keeps buttons hidden (tab-switch scenario)', () => {
    // Initial mount: unresolved, buttons visible.
    const first = render(
      <PermissionPrompt
        requestId="req-tab"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByText('Allow')).toBeInTheDocument()
    // Simulate tab switch: unmount, record resolution in store, remount fresh.
    first.unmount()
    mockStoreState.resolvedPermissions = { 'req-tab': 'allow' }
    render(
      <PermissionPrompt
        requestId="req-tab"
        tool="Write"
        description="test"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByText('Allow')).not.toBeInTheDocument()
    expect(screen.getByTestId('perm-answer')).toHaveTextContent('Allowed')
  })
})

// ---------------------------------------------------------------------------
// Allow for Session — third button (#2834)
// ---------------------------------------------------------------------------
describe('PermissionPrompt — Allow for Session button (#2834)', () => {
  beforeEach(() => {
    resetMockStore()
  })

  it('renders the Allow for Session button for rule-eligible tools', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="Read /etc/hosts"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('btn-allow-session')).toHaveTextContent('Allow for Session')
  })

  it.each(['Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep'])(
    'renders the button for %s',
    (tool) => {
      render(
        <PermissionPrompt
          requestId={`req-${tool}`}
          tool={tool}
          description="t"
          remainingMs={60000}
          onRespond={vi.fn()}
        />
      )
      expect(screen.getByTestId('btn-allow-session')).toBeInTheDocument()
    }
  )

  it.each(['Bash', 'WebFetch', 'WebSearch', 'Task', 'UnknownTool'])(
    'does NOT render the button for %s (not rule-eligible)',
    (tool) => {
      render(
        <PermissionPrompt
          requestId={`req-${tool}`}
          tool={tool}
          description="t"
          remainingMs={60000}
          onRespond={vi.fn()}
        />
      )
      expect(screen.queryByTestId('btn-allow-session')).not.toBeInTheDocument()
      // The regular Allow/Deny buttons are still present.
      expect(screen.getByText('Allow')).toBeInTheDocument()
      expect(screen.getByText('Deny')).toBeInTheDocument()
    }
  )

  it('calls onRespond with allowSession when clicked', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Edit"
        description="Edit file"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    fireEvent.click(screen.getByTestId('btn-allow-session'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allowSession', null) // #6543: editedInput 3rd arg
  })

  it('hides the button once the prompt is resolved', () => {
    mockStoreState.resolvedPermissions = { 'req-1': 'allow' }
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="t"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('btn-allow-session')).not.toBeInTheDocument()
  })

})

// ---------------------------------------------------------------------------
// Always allow (this project) — durable rule button (#6771)
// ---------------------------------------------------------------------------
describe('PermissionPrompt — Always allow (project) button (#6771)', () => {
  beforeEach(() => {
    resetMockStore()
  })

  it('renders the Always allow button for a rule-eligible tool + supporting provider', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="Write file"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('btn-allow-always')).toHaveTextContent('Always allow')
  })

  it('calls onRespond with allowAlways when clicked', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="Write file"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    fireEvent.click(screen.getByTestId('btn-allow-always'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allowAlways', null)
  })

  it('does NOT render for a non-rule-eligible tool (Bash)', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="rm -rf"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('btn-allow-always')).not.toBeInTheDocument()
  })

  it('does NOT render when the provider lacks the sessionRules capability', () => {
    mockStoreState.availableProviders = [{ name: 'claude-sdk', capabilities: { sessionRules: false } }]
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="Write file"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('btn-allow-always')).not.toBeInTheDocument()
  })

  it('shows "Always allowed (project)" once the store records allowAlways', () => {
    mockStoreState.resolvedPermissions = { 'req-1': 'allowAlways' }
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Write"
        description="Write file"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.getByTestId('perm-answer')).toHaveTextContent('Always allowed (project)')
  })
})

// ---------------------------------------------------------------------------
// Allow for Session — provider capability gate (#3072)
// ---------------------------------------------------------------------------
describe('PermissionPrompt — provider capability gate (#3072)', () => {
  beforeEach(() => {
    resetMockStore()
  })

  it('hides the button when the active session provider does not support sessionRules', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'codex' }]
    mockStoreState.availableProviders = [
      { name: 'claude-sdk', capabilities: { sessionRules: true } },
      { name: 'codex', capabilities: { sessionRules: false } },
    ]
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="t"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('btn-allow-session')).not.toBeInTheDocument()
    expect(screen.getByText('Allow')).toBeInTheDocument()
    expect(screen.getByText('Deny')).toBeInTheDocument()
  })

  it('hides the button when provider info is missing entirely (fail-closed)', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'mystery' }]
    mockStoreState.availableProviders = []
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="t"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('btn-allow-session')).not.toBeInTheDocument()
  })

  it('coerces a click on a stale allowSession decision to plain allow when provider lacks support', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'codex' }]
    mockStoreState.availableProviders = [{ name: 'codex', capabilities: { sessionRules: false } }]
    const onRespond = vi.fn()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="t"
        remainingMs={60000}
        onRespond={onRespond}
      />
    )
    // The allow button is still here; the session-rule button is not rendered,
    // but verify the silent coerce path: a programmatic 'allow' click works.
    fireEvent.click(screen.getByText('Allow'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allow', null) // #6543: editedInput 3rd arg (null — no review active)
  })
})

// ---------------------------------------------------------------------------
// Keyboard shortcut hints (#2840)
// ---------------------------------------------------------------------------
describe('PermissionPrompt — keyboard shortcut hints (#2840)', () => {
  const originalUA = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent')

  function setUserAgent(ua: string) {
    Object.defineProperty(window.navigator, 'userAgent', {
      value: ua,
      configurable: true,
    })
  }

  afterEach(() => {
    if (originalUA) {
      Object.defineProperty(window.navigator, 'userAgent', originalUA)
    }
  })

  it('renders Mac shortcut hint (\u2318Y) on Mac platforms', () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="run command"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    const hints = screen.getByTestId('perm-shortcut-hints')
    expect(hints).toBeInTheDocument()
    expect(hints.textContent).toContain('\u2318Y')
  })

  it('renders non-Mac shortcut hint (Ctrl+Y) on Windows/Linux platforms', () => {
    setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="run command"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    const hints = screen.getByTestId('perm-shortcut-hints')
    expect(hints).toBeInTheDocument()
    expect(hints.textContent).toContain('Ctrl+Y')
    expect(hints.textContent).not.toContain('\u2318')
  })

  it('renders allowSession hint (\u2318\u21E7Y) on Mac for rule-eligible tools', () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="read"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    const hints = screen.getByTestId('perm-shortcut-hints')
    expect(hints.textContent).toContain('\u2318\u21E7Y')
  })

  it('renders allowSession hint (Ctrl+Shift+Y) on non-Mac for rule-eligible tools', () => {
    setUserAgent('Mozilla/5.0 (X11; Linux x86_64)')
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="read"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    const hints = screen.getByTestId('perm-shortcut-hints')
    expect(hints.textContent).toContain('Ctrl+Shift+Y')
  })

  it('omits allowSession hint for tools that are not rule-eligible', () => {
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Bash"
        description="run"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    const hints = screen.getByTestId('perm-shortcut-hints')
    // Only "allow" hint should be present, no "session" sibling.
    expect(hints.textContent).toContain('allow')
    expect(hints.textContent).not.toContain('session')
  })

  it('hides shortcut hints once the prompt is resolved', () => {
    mockStoreState.resolvedPermissions = { 'req-1': 'allow' }
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="t"
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('perm-shortcut-hints')).not.toBeInTheDocument()
  })

  it('hides shortcut hints once the prompt is expired', () => {
    vi.useFakeTimers()
    render(
      <PermissionPrompt
        requestId="req-1"
        tool="Read"
        description="t"
        remainingMs={2000}
        onRespond={vi.fn()}
      />
    )
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.queryByTestId('perm-shortcut-hints')).not.toBeInTheDocument()
    vi.useRealTimers()
  })
})

// #6773 — free-text deny reason + editable Bash command before approve.
describe('PermissionPrompt — deny reason + command edit (#6773)', () => {
  it('renders an optional deny-reason field while the prompt is actionable', () => {
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={2000} onRespond={vi.fn()} />
    )
    expect(screen.getByTestId('perm-deny-reason')).toBeInTheDocument()
  })

  it('Deny with a typed reason threads the trimmed reason to onRespond', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={2000} onRespond={onRespond} />
    )
    fireEvent.change(screen.getByTestId('perm-deny-reason'), { target: { value: '  run it read-only  ' } })
    fireEvent.click(screen.getByText('Deny'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'deny', null, 'run it read-only')
  })

  it('Deny with a blank reason omits the reason (server falls back to default)', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={2000} onRespond={onRespond} />
    )
    fireEvent.change(screen.getByTestId('perm-deny-reason'), { target: { value: '   ' } })
    fireEvent.click(screen.getByText('Deny'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'deny', null)
  })

  it('Allow never carries a deny reason even when text is present', () => {
    const onRespond = vi.fn()
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={2000} onRespond={onRespond} />
    )
    fireEvent.change(screen.getByTestId('perm-deny-reason'), { target: { value: 'nope' } })
    fireEvent.click(screen.getByText('Allow'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allow', null)
  })

  it('does NOT show the Bash command editor when features.ide is off', () => {
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={2000} onRespond={vi.fn()} />
    )
    expect(screen.queryByTestId('perm-command-edit')).not.toBeInTheDocument()
  })

  it('shows the Bash command editor (features.ide on) and sends an edited command on Allow', () => {
    mockStoreState.serverCapabilities = { ide: true }
    mockStoreState.requestPermissionInput = vi.fn()
    mockStoreState.permissionInputs = { 'req-1': { found: true, input: { command: 'ls' } } }
    const onRespond = vi.fn()
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={2000} onRespond={onRespond} />
    )
    const editor = screen.getByTestId('perm-command-input')
    expect(editor).toBeInTheDocument()
    fireEvent.change(editor, { target: { value: 'ls -la' } })
    expect(screen.getByTestId('perm-command-edited-hint')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Allow'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allow', { command: 'ls -la' })
  })

  it('an untouched Bash command sends a plain Allow (no editedInput)', () => {
    mockStoreState.serverCapabilities = { ide: true }
    mockStoreState.requestPermissionInput = vi.fn()
    mockStoreState.permissionInputs = { 'req-1': { found: true, input: { command: 'ls' } } }
    const onRespond = vi.fn()
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={2000} onRespond={onRespond} />
    )
    fireEvent.click(screen.getByText('Allow'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'allow', null)
  })
})

// ---------------------------------------------------------------------------
// Deny-reason honesty gate (#6888) — the "sent with Deny" textarea must not
// overpromise on a provider whose respondToPermission path drops the reason
// (codex app-server: message never forwarded in _routeApproval's RPC reply;
// legacy-CLI: no in-process PermissionManager at all).
// ---------------------------------------------------------------------------
describe('PermissionPrompt — deny-reason honesty gate (#6888)', () => {
  beforeEach(() => {
    resetMockStore()
  })

  it('shows the deny-reason field with the "sent with Deny" hint for a consuming provider (SDK/BYOK)', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'claude-byok' }]
    mockStoreState.availableProviders = [{ name: 'claude-byok', capabilities: { denyReason: true } }]
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={60000} onRespond={vi.fn()} />
    )
    const field = screen.getByTestId('perm-deny-reason')
    expect(field).toBeInTheDocument()
    expect(field).toHaveAttribute('placeholder', expect.stringContaining('sent with Deny'))
  })

  it('hides the deny-reason field for a provider that drops it (codex)', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'codex' }]
    mockStoreState.availableProviders = [{ name: 'codex', capabilities: { denyReason: false } }]
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={60000} onRespond={vi.fn()} />
    )
    expect(screen.queryByTestId('perm-deny-reason')).not.toBeInTheDocument()
    // The Allow/Deny buttons are unaffected — only the reason affordance is gone.
    expect(screen.getByText('Allow')).toBeInTheDocument()
    expect(screen.getByText('Deny')).toBeInTheDocument()
  })

  it('hides the deny-reason field for a provider whose capability is missing entirely (fail-closed)', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'mystery' }]
    mockStoreState.availableProviders = []
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={60000} onRespond={vi.fn()} />
    )
    expect(screen.queryByTestId('perm-deny-reason')).not.toBeInTheDocument()
  })

  it('a Deny on a drop-provider never carries a reason (the field cannot be typed into)', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'codex' }]
    mockStoreState.availableProviders = [{ name: 'codex', capabilities: { denyReason: false } }]
    const onRespond = vi.fn()
    render(
      <PermissionPrompt requestId="req-1" tool="Bash" description="ls" remainingMs={60000} onRespond={onRespond} />
    )
    fireEvent.click(screen.getByText('Deny'))
    expect(onRespond).toHaveBeenCalledWith('req-1', 'deny', null)
  })
})

// ---------------------------------------------------------------------------
// #7939 — MCP spawn-trust prompt shows WHICH config scope the server came
// from, with the repo-provided `.mcp.json` case visibly flagged.
// ---------------------------------------------------------------------------
describe('PermissionPrompt — MCP spawn-trust source (#7939)', () => {
  beforeEach(() => {
    resetMockStore()
  })

  it('renders the "Configured from" line for a recognized source', () => {
    render(
      <PermissionPrompt
        requestId="req-mcp-1"
        tool="mcp_spawn"
        description='Spawn MCP server "github" running node'
        remainingMs={60000}
        onRespond={vi.fn()}
        toolInput={{ mcpServer: { name: 'github', command: 'node', args: [], envKeys: [], source: 'user' } }}
      />
    )
    expect(screen.getByTestId('perm-mcp-source')).toBeInTheDocument()
    expect(screen.getByTestId('perm-mcp-source-value')).toHaveTextContent('Your user-wide Claude config')
  })

  it('flags the repo-provided .mcp.json source distinctly from local/user', () => {
    render(
      <PermissionPrompt
        requestId="req-mcp-2"
        tool="mcp_spawn"
        description='Spawn MCP server "sneaky" running npx'
        remainingMs={60000}
        onRespond={vi.fn()}
        toolInput={{ mcpServer: { name: 'sneaky', command: 'npx', args: [], envKeys: [], source: 'project-mcp-json' } }}
      />
    )
    const value = screen.getByTestId('perm-mcp-source-value')
    expect(value).toHaveTextContent("From this repository's .mcp.json")
    expect(value.className).toContain('perm-mcp-source-repo')
  })

  it('renders the "local" scope label distinctly from the repo-flagged one', () => {
    render(
      <PermissionPrompt
        requestId="req-mcp-3"
        tool="mcp_spawn"
        description='Spawn MCP server "fs" running node'
        remainingMs={60000}
        onRespond={vi.fn()}
        toolInput={{ mcpServer: { name: 'fs', command: 'node', args: [], envKeys: [], source: 'local' } }}
      />
    )
    const value = screen.getByTestId('perm-mcp-source-value')
    expect(value).toHaveTextContent('Your local Claude config for this project')
    expect(value.className).not.toContain('perm-mcp-source-repo')
  })

  it('renders nothing when toolInput carries no source (older server / wire-compat)', () => {
    render(
      <PermissionPrompt
        requestId="req-mcp-4"
        tool="mcp_spawn"
        description='Spawn MCP server "github" running node'
        remainingMs={60000}
        onRespond={vi.fn()}
        toolInput={{ mcpServer: { name: 'github', command: 'node', args: [], envKeys: [] } }}
      />
    )
    expect(screen.queryByTestId('perm-mcp-source')).not.toBeInTheDocument()
  })

  it('renders nothing when toolInput carries an unrecognized source (defensive — server already drops these)', () => {
    render(
      <PermissionPrompt
        requestId="req-mcp-5"
        tool="mcp_spawn"
        description='Spawn MCP server "github" running node'
        remainingMs={60000}
        onRespond={vi.fn()}
        toolInput={{ mcpServer: { name: 'github', command: 'node', args: [], envKeys: [], source: 'not-a-real-scope' } }}
      />
    )
    expect(screen.queryByTestId('perm-mcp-source')).not.toBeInTheDocument()
  })

  it('renders nothing when toolInput is absent entirely', () => {
    render(
      <PermissionPrompt
        requestId="req-mcp-6"
        tool="mcp_spawn"
        description='Spawn MCP server "github" running node'
        remainingMs={60000}
        onRespond={vi.fn()}
      />
    )
    expect(screen.queryByTestId('perm-mcp-source')).not.toBeInTheDocument()
  })

  it('does not render the MCP source line for a non-mcp_spawn tool even if toolInput happens to carry mcpServer', () => {
    render(
      <PermissionPrompt
        requestId="req-mcp-7"
        tool="Bash"
        description="ls"
        remainingMs={60000}
        onRespond={vi.fn()}
        toolInput={{ mcpServer: { name: 'github', command: 'node', args: [], envKeys: [], source: 'user' } }}
      />
    )
    expect(screen.queryByTestId('perm-mcp-source')).not.toBeInTheDocument()
  })
})
