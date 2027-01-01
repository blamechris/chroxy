/**
 * ActivityIndicator pending-background-shell surfacing (#4418).
 *
 * PR #4416 landed the server-side tracking + protocol surface for backgrounded
 * Bash shells. The dashboard store populates `sessionStates[id]
 * .pendingBackgroundShells` via `handleBackgroundWorkChanged` and the
 * `session_list` seed. This test locks in the ActivityIndicator's renderer
 * half: when an idle session is still waiting on background work, the chip
 * surfaces "Waiting on background work" with the command text, rather than
 * disappearing entirely. During an active turn the existing "Running <tool>"
 * label dominates — pending shells are SECONDARY.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { ActivityIndicator } from './ActivityIndicator'

let storeState: Record<string, unknown> = {}

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: unknown) => unknown) => {
    const sessionStates: Record<string, unknown> = (storeState.sessionStates as Record<string, unknown>) ?? {}
    const store = {
      activeSessionId: storeState.activeSessionId ?? 'sess-1',
      sessionStates,
      serverResultTimeoutMs: storeState.serverResultTimeoutMs ?? 30 * 60 * 1000,
    }
    return selector(store)
  },
}))

// Same useShallow pass-through pattern the inflight tests use — the mocked
// store selector returns the projection object directly.
vi.mock('zustand/react/shallow', () => ({
  useShallow: (fn: unknown) => fn,
}))

afterEach(() => cleanup())

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ActivityIndicator — pending background shells (#4418)', () => {
  it('renders "Waiting on background work" with the command text when idle and one shell is pending', () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'brk57kt6pm', command: 'npm run build', startedAt: now - 10_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const label = screen.getByTestId('activity-indicator-label')
    expect(label.textContent).toMatch(/Waiting on background work/)
    expect(label.textContent).toMatch(/npm run build/)
  })

  it('uses the most-recently-started shell when multiple are pending', () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'oldid01', command: 'sleep 60', startedAt: now - 30_000 },
            { shellId: 'newid02', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const label = screen.getByTestId('activity-indicator-label')
    expect(label.textContent).toMatch(/Waiting on background work/)
    expect(label.textContent).toMatch(/npm test/)
    expect(label.textContent).not.toMatch(/sleep 60/)
  })

  it('falls back to the shellId when the command text is empty', () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'brk57kt6pm', command: '', startedAt: now - 4_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const label = screen.getByTestId('activity-indicator-label')
    expect(label.textContent).toMatch(/Waiting on background work/)
    expect(label.textContent).toMatch(/brk57kt6pm/)
  })

  it('does not shadow the "Running <tool>" label during an active turn', () => {
    // _isBusy=true (isIdle=false) with both an in-flight tool AND a pending
    // background shell: the existing tool label must win. Pending shells are
    // SECONDARY during a live turn — they only surface when the turn ends.
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: false,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [
            { toolUseId: 'tu-1', tool: 'WebFetch', startedAt: now - 3_000 },
          ],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'brk57kt6pm', command: 'npm run build', startedAt: now - 10_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const label = screen.getByTestId('activity-indicator-label')
    expect(label.textContent).toMatch(/Running\s+WebFetch/)
    expect(label.textContent).not.toMatch(/Waiting on background work/)
  })

  it('clears the banner when a completion snapshot drops the previously-pending shell (#5178)', () => {
    // B1 (#5187) reaps a finished background shell server-side and re-emits the
    // `background_work_changed` snapshot WITHOUT it. The dashboard reconciles
    // that snapshot via snapshot-replace, so the shell drops out of
    // `pendingBackgroundShells` and the "Waiting on background work" banner
    // must disappear. Without B1 the shell stayed pending forever and the
    // banner stuck — this pins the clear path.
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'brk57kt6pm', command: 'npm run build', startedAt: now - 10_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    const { container, rerender } = render(<ActivityIndicator />)
    // Banner is up while the shell is pending.
    expect(screen.getByTestId('activity-indicator-label').textContent).toMatch(
      /Waiting on background work/,
    )

    // Server reaps the shell and re-broadcasts an empty snapshot. The store's
    // snapshot-replace reconciliation leaves `pendingBackgroundShells` empty.
    ;(storeState.sessionStates as Record<string, { pendingBackgroundShells: unknown[] }>)[
      'sess-1'
    ]!.pendingBackgroundShells = []
    rerender(<ActivityIndicator />)

    // Banner must be gone — no stale entry left behind.
    expect(screen.queryByTestId('activity-indicator-label')).toBeNull()
    expect(container.firstChild).toBeNull()
  })

  it('reconciles a multi-shell snapshot down to the survivors when one completes (#5178)', () => {
    // Defensive reconciliation: a completion snapshot that still lists OTHER
    // shells must keep the banner but drop only the finished one. The banner
    // can only ever reflect shells present in the latest snapshot — no stale
    // headline survives a shell's completion.
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'old01', command: 'sleep 60', startedAt: now - 30_000 },
            { shellId: 'new02', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    const { rerender } = render(<ActivityIndicator />)
    // Newest shell headlines while both are pending.
    expect(screen.getByTestId('activity-indicator-label').textContent).toMatch(/npm test/)

    // `npm test` finishes; the next snapshot lists only the still-running one.
    ;(
      storeState.sessionStates as Record<string, { pendingBackgroundShells: unknown[] }>
    )['sess-1']!.pendingBackgroundShells = [
      { shellId: 'old01', command: 'sleep 60', startedAt: now - 30_000 },
    ]
    rerender(<ActivityIndicator />)

    // Banner stays up, now headlining the survivor — the completed shell is
    // gone, not stuck as a stale headline.
    const label = screen.getByTestId('activity-indicator-label')
    expect(label.textContent).toMatch(/Waiting on background work/)
    expect(label.textContent).toMatch(/sleep 60/)
    expect(label.textContent).not.toMatch(/npm test/)
    // Single survivor ⇒ no overflow disclosure.
    expect(screen.queryByTestId('activity-indicator-more-badge')).toBeNull()
  })

  it('renders nothing when idle with no pending background shells (regression)', () => {
    // Pre-#4418 behaviour: idle session renders nothing. Pin this so the new
    // surface only activates when shells are actually pending.
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: Date.now() - 1_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [],
          inactivityWarning: null,
        },
      },
    }
    const { container } = render(<ActivityIndicator />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when idle with pendingBackgroundShells undefined (pre-#4307 server)', () => {
    // Older servers omit the field entirely — consumers must treat undefined
    // as "no pending work" rather than crashing or rendering a chip.
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: Date.now() - 1_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          inactivityWarning: null,
        },
      },
    }
    const { container } = render(<ActivityIndicator />)
    expect(container.firstChild).toBeNull()
  })
})

describe('ActivityIndicator — pending-shell command truncation (#4420)', () => {
  it('renders the full command when it fits inside the cap', () => {
    const now = Date.now()
    const cmd = 'npm test'
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'brk57kt6pm', command: cmd, startedAt: now - 10_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const label = screen.getByTestId('activity-indicator-label')
    expect(label.textContent).toContain(cmd)
    expect(label.textContent).not.toMatch(/…/)
  })

  it.each([
    ['npm test -- --coverage --reporter=json --bail --testPathPattern=foo --runInBand --silent', 'npm test -- --coverage --reporter=json '],
    ['npm test ' + 'x'.repeat(29) + '😀y', 'npm test ' + 'x'.repeat(29)],
  ])('truncates long commands with a tail-ellipsis and exposes the full command via title (#10368): %s', (longCmd, prefix) => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'brk57kt6pm', command: longCmd, startedAt: now - 10_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const label = screen.getByTestId('activity-indicator-label')
    // Truncated form: ends with the ellipsis marker, does NOT contain the full command.
    expect(label.textContent).toMatch(/…/)
    expect(label.textContent).not.toContain(longCmd)
    expect(label.textContent).toContain(prefix + '…')
    // Start of the command (the binary name) is preserved.
    expect(label.textContent).toContain('npm test')
    // The full command is still reachable via the `title` attribute on the chip
    // so the truncation isn't lossy.
    const chip = screen.getByLabelText('Waiting on background work')
    expect(chip.getAttribute('title')).toBe(longCmd)
  })
})

describe('ActivityIndicator — pending-shell disclosure for multiple shells (#4421)', () => {
  it('renders a "+N more" badge when multiple shells are pending', () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'old01', command: 'sleep 60', startedAt: now - 30_000 },
            { shellId: 'mid02', command: 'tail -f /var/log/system.log', startedAt: now - 20_000 },
            { shellId: 'new03', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const more = screen.getByTestId('activity-indicator-more-badge')
    // 3 total - 1 already in the headline label = +2 more.
    expect(more.textContent).toContain('+2')
  })

  it('omits the "+N more" badge when only one shell is pending', () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'only01', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    expect(screen.queryByTestId('activity-indicator-more-badge')).toBeNull()
  })

  it('toggles a popover listing every pending shell when the disclosure button is clicked', () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'old01', command: 'sleep 60', startedAt: now - 30_000 },
            { shellId: 'new02', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    // Popover is closed by default.
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
    // Click the disclosure button to open it.
    const toggle = screen.getByTestId('activity-indicator-disclosure')
    fireEvent.click(toggle)
    const popover = screen.getByTestId('activity-indicator-popover')
    // Every pending shell is listed (by command).
    expect(popover.textContent).toContain('sleep 60')
    expect(popover.textContent).toContain('npm test')
    // Clicking again closes the popover.
    fireEvent.click(toggle)
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
  })

  it('announces the total shell count and wires aria-controls when the popover is open (#4428)', () => {
    // The disclosure button's aria-label previously said "Show N additional
    // pending background shells" where N = overflowShells.length. But when
    // opened, the popover lists the headline shell + every overflow shell,
    // so the announcement understated the dialog by one. Pin the new wording
    // (total count) and the aria-controls relationship to the popover id.
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'old01', command: 'sleep 60', startedAt: now - 30_000 },
            { shellId: 'mid02', command: 'tail -f /var/log/system.log', startedAt: now - 20_000 },
            { shellId: 'new03', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    const toggle = screen.getByTestId('activity-indicator-disclosure')
    // Closed state: aria-label uses total count (headline + overflow), and
    // aria-controls is absent because nothing is exposed yet.
    expect(toggle.getAttribute('aria-label')).toBe('Show all 3 pending background shells')
    expect(toggle.getAttribute('aria-controls')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(toggle)
    const popover = screen.getByTestId('activity-indicator-popover')
    // aria-controls now points at the popover's id so AT can follow the link.
    const popoverId = popover.getAttribute('id')
    expect(popoverId).toBeTruthy()
    expect(toggle.getAttribute('aria-controls')).toBe(popoverId)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    // Announcement count must match the number of <li> entries the dialog
    // actually renders — this is the core "off-by-one" guard.
    const items = popover.querySelectorAll('li')
    const announced = toggle.getAttribute('aria-label') ?? ''
    const match = /Show all (\d+) pending background shells/.exec(announced)
    expect(match).not.toBeNull()
    expect(Number(match![1])).toBe(items.length)
  })

  it('does not render the disclosure button when only one shell is pending', () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'only01', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
    render(<ActivityIndicator />)
    expect(screen.queryByTestId('activity-indicator-disclosure')).toBeNull()
  })
})

describe('ActivityIndicator — popover dismiss paths (#4427)', () => {
  // Shared fixture for the dismiss-path tests: two pending shells means the
  // disclosure button + overflow popover render, which is the precondition
  // for outside-click / Escape dismissal to matter.
  const seedTwoPendingShells = () => {
    const now = Date.now()
    storeState = {
      activeSessionId: 'sess-1',
      serverResultTimeoutMs: 30 * 60 * 1000,
      sessionStates: {
        'sess-1': {
          isIdle: true,
          lastClientActivityAt: now - 2_000,
          messages: [],
          activeTools: [],
          activeAgents: [],
          pendingBackgroundShells: [
            { shellId: 'old01', command: 'sleep 60', startedAt: now - 30_000 },
            { shellId: 'new02', command: 'npm test', startedAt: now - 5_000 },
          ],
          inactivityWarning: null,
        },
      },
    }
  }

  it('closes the popover when the user clicks outside of it', () => {
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    fireEvent.click(screen.getByTestId('activity-indicator-disclosure'))
    expect(screen.getByTestId('activity-indicator-popover')).toBeTruthy()
    // mousedown is the listener the component subscribes to (matches the
    // pre-click moment so the popover dismisses before focus moves).
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
  })

  it('keeps the popover open when the user mousedowns inside it', () => {
    // Sanity check: outside-click dismiss must not fire on clicks that hit
    // popover children (e.g. selecting text in a <code> entry).
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    fireEvent.click(screen.getByTestId('activity-indicator-disclosure'))
    const popover = screen.getByTestId('activity-indicator-popover')
    fireEvent.mouseDown(popover)
    expect(screen.queryByTestId('activity-indicator-popover')).toBeTruthy()
  })

  it('dismisses a logically open popover on outside mousedown while a new turn hides it (#9834)', () => {
    seedTwoPendingShells()
    const { rerender } = render(<ActivityIndicator />)
    fireEvent.click(screen.getByTestId('activity-indicator-disclosure'))
    expect(screen.getByTestId('activity-indicator-popover')).toBeTruthy()

    const session = (storeState.sessionStates as Record<string, { isIdle: boolean }>)['sess-1']!
    session.isIdle = false
    rerender(<ActivityIndicator />)
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
    expect(screen.queryByTestId('activity-indicator-disclosure')).toBeNull()
    fireEvent.mouseDown(document.body)

    // Both shells survive the turn. Returning to idle must not reopen a
    // popover the user already dismissed while its element was absent.
    session.isIdle = true
    rerender(<ActivityIndicator />)
    expect(screen.getByTestId('activity-indicator-disclosure').getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
  })

  it('keeps the popover open when the user mousedowns the disclosure button itself', () => {
    // The disclosure button owns the toggle; a mousedown there must not race
    // the click handler and pre-close, otherwise the click would re-open the
    // popover instead of closing it (and vice versa).
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    const disclosure = screen.getByTestId('activity-indicator-disclosure')
    fireEvent.click(disclosure)
    expect(screen.getByTestId('activity-indicator-popover')).toBeTruthy()
    fireEvent.mouseDown(disclosure)
    expect(screen.queryByTestId('activity-indicator-popover')).toBeTruthy()
  })

  it('closes the popover when Escape is pressed', () => {
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    fireEvent.click(screen.getByTestId('activity-indicator-disclosure'))
    expect(screen.getByTestId('activity-indicator-popover')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
  })

  it('restores focus to the disclosure button when Escape dismisses the popover (#4445)', () => {
    // WAI-ARIA APG: a disclosure-triggered dialog dismissed via Escape
    // should return focus to the invoker so keyboard users don't get
    // parked on document.body and lose their place in the tab order.
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    const disclosure = screen.getByTestId('activity-indicator-disclosure')
    fireEvent.click(disclosure)
    expect(screen.getByTestId('activity-indicator-popover')).toBeTruthy()
    // Move focus into the popover to simulate a keyboard user who has
    // tabbed into the dialog. The Escape dismiss must yank focus back
    // to the disclosure regardless of which element currently holds it.
    const popover = screen.getByTestId('activity-indicator-popover')
    ;(popover as HTMLElement).focus()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
    expect(document.activeElement).toBe(disclosure)
  })

  it('does NOT restore focus to the disclosure button on outside-click dismiss (#4445)', () => {
    // Outside-click dismiss intentionally leaves focus where the user
    // clicked — stealing it back would fight their pointer intent. Only
    // the keyboard-only Escape path restores focus per APG guidance.
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    const disclosure = screen.getByTestId('activity-indicator-disclosure')
    fireEvent.click(disclosure)
    expect(screen.getByTestId('activity-indicator-popover')).toBeTruthy()
    // Move focus elsewhere first so we can assert focus is NOT pulled
    // back to the disclosure after the outside-click dismiss.
    document.body.focus()
    expect(document.activeElement).not.toBe(disclosure)
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
    expect(document.activeElement).not.toBe(disclosure)
  })

  it('ignores non-Escape keys', () => {
    // Regression guard: the keydown listener must filter by `event.key` so
    // typing in another input doesn't dismiss the popover.
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    fireEvent.click(screen.getByTestId('activity-indicator-disclosure'))
    fireEvent.keyDown(document, { key: 'a' })
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(screen.queryByTestId('activity-indicator-popover')).toBeTruthy()
  })

  it('does not attach document listeners while the popover is closed', () => {
    // Idle chip: no perf hit. Spy on document.addEventListener and assert no
    // mousedown/keydown listeners are attached for the lifetime of the render.
    const addSpy = vi.spyOn(document, 'addEventListener')
    seedTwoPendingShells()
    render(<ActivityIndicator />)
    // Popover starts closed — no document listener subscriptions yet.
    const calls = addSpy.mock.calls.map((c) => c[0])
    expect(calls).not.toContain('mousedown')
    expect(calls).not.toContain('keydown')
    // Cross-check: simulating the dismiss events with the popover closed has
    // no effect on the chip's contents (we'd assert "popover not visible"
    // either way; this just confirms no stray state mutation).
    fireEvent.mouseDown(document.body)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('activity-indicator-popover')).toBeNull()
    addSpy.mockRestore()
  })

  it('detaches both document listeners when the popover closes', () => {
    // After Escape closes the popover, a subsequent mousedown / keydown must
    // not hit a stale handler (closure on prior state, or repeated
    // setPopoverOpen(false) on an already-closed popover).
    seedTwoPendingShells()
    const removeSpy = vi.spyOn(document, 'removeEventListener')
    render(<ActivityIndicator />)
    fireEvent.click(screen.getByTestId('activity-indicator-disclosure'))
    fireEvent.keyDown(document, { key: 'Escape' })
    const removed = removeSpy.mock.calls.map((c) => c[0])
    expect(removed).toContain('mousedown')
    expect(removed).toContain('keydown')
    removeSpy.mockRestore()
  })
})
