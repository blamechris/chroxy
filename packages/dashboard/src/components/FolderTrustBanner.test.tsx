/**
 * FolderTrustBanner: the banner for an untrusted folder, the review dialog, and
 * the indicator for a trusted one. Each claim has a control (the opposite state).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { FolderTrustBanner } from './FolderTrustBanner'
import { getTabbables } from '../hooks/useModalOverlay'
import type { FolderTrustEntry } from '../store/types'

afterEach(() => { cleanup() })

const summary: NonNullable<FolderTrustEntry['summary']> = {
  files: [{ path: '/p/.mcp.json' }, { path: '/p/.claude/settings.json' }, { path: '/p/.claude/agents/a.md', linkTarget: '/shared/a.md' }],
  mcpServers: [{ file: '/p/.mcp.json', name: 'github', command: 'npx', args: ['-y', 'server-github'], envKeys: ['GITHUB_TOKEN'] }],
  hooks: [{ file: '/p/.claude/settings.json', event: 'PreToolUse', commands: ['echo checking'] }],
  statusLine: [{ file: '/p/.claude/settings.json', command: 'status.sh' }],
  enabledPlugins: [{ file: '/p/.claude/settings.json', plugin: 'tools@market' }],
  counts: { agents: 2, skills: 1, commands: 0 },
  warnings: [],
  hasCommandBearingFiles: true,
  untrustable: false,
}
const digest = 'a'.repeat(64)
const untrusted: FolderTrustEntry = { status: 'untrusted', summary, digest, appliesFrom: 'restart' }
const trusted: FolderTrustEntry = { status: 'trusted', summary, digest, appliesFrom: 'next_turn' }

const props = (over = {}) => ({ entry: untrusted, onTrust: vi.fn(), onUntrust: vi.fn(), ...over })

describe('<FolderTrustBanner> untrusted', () => {
  it('shows the banner with a Review button and no dialog', () => {
    render(<FolderTrustBanner {...props()} />)
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent("This folder's project settings are not loaded.")
    expect(screen.getByTestId('folder-trust-review')).toBeInTheDocument()
    expect(screen.queryByTestId('folder-trust-dialog')).toBeNull()
  })

  it('Review opens a dialog listing servers with command and args, hooks, status line, plugins, counts and paths', () => {
    render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    const dialog = screen.getByTestId('folder-trust-dialog')
    expect(within(dialog).getByTestId('folder-trust-mcp-server')).toHaveTextContent('github')
    expect(within(dialog).getByTestId('folder-trust-mcp-server')).toHaveTextContent('npx -y server-github')
    expect(within(dialog).getByTestId('folder-trust-mcp-server')).toHaveTextContent('GITHUB_TOKEN')
    expect(within(dialog).getByTestId('folder-trust-hook')).toHaveTextContent('PreToolUse')
    expect(within(dialog).getByTestId('folder-trust-hook')).toHaveTextContent('echo checking')
    expect(within(dialog).getByTestId('folder-trust-status-line')).toHaveTextContent('status.sh')
    expect(within(dialog).getByTestId('folder-trust-plugin')).toHaveTextContent('tools@market')
    expect(within(dialog).getByTestId('folder-trust-counts')).toHaveTextContent('2 agent files, 1 skill file, 0 command files')
    expect(within(dialog).getAllByTestId('folder-trust-file').map((n) => n.querySelector('code')?.textContent)).toEqual(summary.files.map((f) => f.path))
    expect(within(dialog).getByTestId('folder-trust-link')).toHaveTextContent('→ /shared/a.md')
  })

  it('the dialog carries the warning line and when the change applies', () => {
    render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-warning')).toHaveTextContent('Trusting this folder lets these settings run, along with the code they point to.')
    expect(screen.getByTestId('folder-trust-applies')).toHaveTextContent('Restart the session to apply')
  })

  it('says "Applies from the next turn" for a claude-sdk session', () => {
    render(<FolderTrustBanner {...props({ entry: { ...untrusted, appliesFrom: 'next_turn' } })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-applies')).toHaveTextContent('Applies from the next turn')
  })

  it('Trust this folder calls onTrust; Cancel closes without trusting', () => {
    const onTrust = vi.fn()
    render(<FolderTrustBanner {...props({ onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-cancel'))
    expect(onTrust).not.toHaveBeenCalled()
    expect(screen.queryByTestId('folder-trust-dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledTimes(1)
    expect(onTrust).toHaveBeenCalledWith(digest)
  })

  it('disables Trust while a change is in flight and shows a failure reason', () => {
    render(<FolderTrustBanner {...props({ pending: true, error: 'The trust change could not be saved' })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-confirm')).toBeDisabled()
    expect(screen.getByTestId('folder-trust-error')).toHaveTextContent('The trust change could not be saved')
  })

  it('closes the dialog once the folder becomes trusted', () => {
    const { rerender } = render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-dialog')).toBeInTheDocument()
    rerender(<FolderTrustBanner {...props({ entry: trusted })} />)
    expect(screen.queryByTestId('folder-trust-dialog')).toBeNull()
  })

  it('the controls meet the 44px tap-target floor', () => {
    render(<FolderTrustBanner {...props()} />)
    expect(screen.getByTestId('folder-trust-review')).toHaveStyle({ minHeight: '44px', minWidth: '44px' })
  })
})

describe('<FolderTrustBanner> snapshot', () => {
  const newer: FolderTrustEntry = { ...untrusted, digest: 'd'.repeat(64), summary: { ...summary, files: [{ path: '/p/.mcp.json' }, { path: '/p/NEW.md' }] } }

  it('renders from the snapshot taken at Review and sends THAT digest', () => {
    const onTrust = vi.fn()
    const { rerender } = render(<FolderTrustBanner {...props({ onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    rerender(<FolderTrustBanner {...props({ onTrust, entry: newer })} />)
    expect(screen.getAllByTestId('folder-trust-file').map((n) => n.querySelector('code')?.textContent)).toEqual(summary.files.map((f) => f.path))
    expect(screen.getByTestId('folder-trust-changed')).toHaveTextContent('This folder changed since you opened it. Review again.')
    expect(screen.getByTestId('folder-trust-confirm')).toBeDisabled()
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).not.toHaveBeenCalled()
  })

  it('Reload takes a new snapshot, re-enables Trust, and sends the new digest', () => {
    const onTrust = vi.fn()
    const { rerender } = render(<FolderTrustBanner {...props({ onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    rerender(<FolderTrustBanner {...props({ onTrust, entry: newer })} />)
    fireEvent.click(screen.getByTestId('folder-trust-reload'))
    expect(screen.queryByTestId('folder-trust-changed')).toBeNull()
    expect(screen.getAllByTestId('folder-trust-file')).toHaveLength(2)
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledWith(newer.digest)
  })

  it('a state with the SAME digest arriving while the dialog is open is not a change', () => {
    const { rerender } = render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    rerender(<FolderTrustBanner {...props({ entry: { ...untrusted } })} />)
    expect(screen.queryByTestId('folder-trust-changed')).toBeNull()
    expect(screen.getByTestId('folder-trust-confirm')).not.toBeDisabled()
  })
})

describe('<FolderTrustBanner> running sessions', () => {
  it('says project settings stay loaded in a running session that launched with them, when not trusted', () => {
    render(<FolderTrustBanner {...props({ entry: { ...untrusted, launchedWithProject: true } })} />)
    expect(screen.getByTestId('folder-trust-still-loaded')).toHaveTextContent('Project settings stay loaded in this running session until it restarts')
  })

  it.each([[false], [undefined]])('says nothing of the kind when launchedWithProject is %s', (launchedWithProject) => {
    render(<FolderTrustBanner {...props({ entry: { ...untrusted, launchedWithProject } })} />)
    expect(screen.queryByTestId('folder-trust-still-loaded')).toBeNull()
  })

  it('does not show it for a trusted folder', () => {
    render(<FolderTrustBanner {...props({ entry: { ...trusted, launchedWithProject: true } })} />)
    expect(screen.queryByTestId('folder-trust-still-loaded')).toBeNull()
  })
})

describe('<FolderTrustBanner> trusted', () => {
  it('shows a small indicator with Stop trusting, and no banner', () => {
    const onUntrust = vi.fn()
    render(<FolderTrustBanner {...props({ entry: trusted, onUntrust })} />)
    expect(screen.queryByTestId('folder-trust-banner')).toBeNull()
    expect(screen.getByTestId('folder-trust-trusted')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('folder-trust-untrust'))
    expect(onUntrust).toHaveBeenCalledTimes(1)
  })
})

describe('<FolderTrustBanner> what can be trusted', () => {
  const open = (entry: FolderTrustEntry) => {
    render(<FolderTrustBanner {...props({ entry })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
  }

  it('hides Trust this folder when there is no summary or no digest (a session-bound client)', () => {
    open({ status: 'untrusted', appliesFrom: 'restart' })
    expect(screen.queryByTestId('folder-trust-confirm')).toBeNull()
    expect(screen.queryByTestId('folder-trust-warning')).toBeNull()
    expect(screen.getByTestId('folder-trust-readonly')).toBeInTheDocument()
    cleanup()
    open({ status: 'untrusted', summary, appliesFrom: 'restart' })
    expect(screen.queryByTestId('folder-trust-confirm')).toBeNull()
  })

  it('hides Trust this folder for a folder that could not be reviewed completely, and shows why', () => {
    open({ ...untrusted, summary: { ...summary, untrustable: true, warnings: ['Cannot review this folder: /p/x: not a regular file'] } })
    expect(screen.queryByTestId('folder-trust-confirm')).toBeNull()
    expect(screen.getByTestId('folder-trust-incomplete')).toHaveTextContent('not a regular file')
  })

  it('a folder too large to review says so', () => {
    open({ ...untrusted, summary: { ...summary, untrustable: true, warnings: ['This folder is too large to review (more than 20000 directories)'] } })
    expect(screen.getByTestId('folder-trust-incomplete')).toHaveTextContent('This folder is too large to review (more than 20000 directories)')
    expect(screen.queryByTestId('folder-trust-confirm')).toBeNull()
  })

  it('a folder that is only too large to review says to start in a project folder, not "Fix what is listed" (#9528)', () => {
    open({ ...untrusted, summary: { ...summary, untrustable: true, warnings: ['This folder is too large to review (more than 2000 settings files)'] } })
    const why = screen.getByTestId('folder-trust-incomplete')
    expect(why).toHaveTextContent('This folder is too large to review (more than 2000 settings files)')
    expect(screen.getByTestId('folder-trust-too-large')).toHaveTextContent('Start a session in a single project folder instead: a smaller folder can usually be reviewed and trusted.')
    expect(why.textContent?.includes('Fix what is listed')).toBe(false)
    expect(screen.queryByTestId('folder-trust-confirm')).toBeNull()
  })

  it('a too-large note beside another blocking reason keeps the "Fix what is listed" text (#9528)', () => {
    open({ ...untrusted, summary: { ...summary, untrustable: true, warnings: [
      'This folder is too large to review (more than 2000 settings files)',
      'Cannot review this folder: /p/x: not a regular file',
    ] } })
    const why = screen.getByTestId('folder-trust-incomplete')
    expect(why.textContent?.includes('Fix what is listed')).toBe(true)
    expect(screen.queryByTestId('folder-trust-too-large')).toBeNull()
  })

  it('a too-large note beside "N more problems not shown" keeps the "Fix what is listed" text (#9528)', () => {
    open({ ...untrusted, summary: { ...summary, untrustable: true, warnings: [
      'This folder is too large to review (more than 2000 settings files)',
      '3 more problems not shown',
    ] } })
    expect(screen.getByTestId('folder-trust-incomplete').textContent?.includes('Fix what is listed')).toBe(true)
    expect(screen.queryByTestId('folder-trust-too-large')).toBeNull()
  })

  it('a folder with nothing command-bearing says so, and can still be trusted', () => {
    open({ ...untrusted, summary: { ...summary, files: [], mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [], counts: { agents: 0, skills: 0, commands: 0 }, hasCommandBearingFiles: false } })
    expect(screen.getByTestId('folder-trust-no-commands')).toHaveTextContent("No commands found; trusting loads this folder's CLAUDE.md, rules and other project settings.")
    expect(screen.getByTestId('folder-trust-confirm')).toBeInTheDocument()
  })

  it('surfaces the "N more not shown" and size warnings in the dialog', () => {
    open({ ...untrusted, summary: { ...summary, warnings: ['10 more MCP servers not shown', 'Folder tree too large to scan fully: nested skills beyond 5000 directories are not covered'] } })
    const warnings = screen.getByTestId('folder-trust-warnings')
    expect(warnings).toHaveTextContent('10 more MCP servers not shown')
    expect(warnings).toHaveTextContent('nested skills beyond 5000 directories')
    expect(screen.getByTestId('folder-trust-confirm')).toBeInTheDocument()
  })
})

describe('<FolderTrustBanner> nothing to show', () => {
  it.each([
    ['no state yet', undefined],
    ['a provider that does not run claude', { ...untrusted, appliesFrom: 'n/a' } as FolderTrustEntry],
  ])('renders nothing for %s', (_label, entry) => {
    const { container } = render(<FolderTrustBanner {...props({ entry })} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('FolderTrustBanner dialog layout', () => {
  it('scrolls the summary inside the dialog so the buttons stay reachable', () => {
    render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    const scroll = screen.getByTestId('folder-trust-summary-scroll')
    expect(scroll.style.overflowY).toBe('auto')
    expect(scroll.style.maxHeight).not.toBe('')
    // The buttons are outside the scrolling area.
    expect(within(scroll).queryByTestId('folder-trust-confirm')).toBeNull()
    expect(screen.getByTestId('folder-trust-confirm')).toBeInTheDocument()
  })
})

describe('<FolderTrustBanner> read-only review (#9382)', () => {
  const HARD = 'Cannot review this folder: /p/x: not a regular file'
  const SOFT = '/p/.mcp.json: not valid JSON'
  const incomplete: FolderTrustEntry = { ...untrusted, summary: { ...summary, untrustable: true, warnings: [HARD, SOFT] } }
  const sessionBound: FolderTrustEntry = { status: 'untrusted', appliesFrom: 'restart' }
  const openIt = (entry: FolderTrustEntry) => {
    render(<FolderTrustBanner {...props({ entry })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    return screen.getByTestId('folder-trust-dialog')
  }

  it('does not promise a review-to-trust before opening a read-only state', () => {
    for (const entry of [incomplete, sessionBound]) {
      render(<FolderTrustBanner {...props({ entry })} />)
      const button = screen.getByTestId('folder-trust-review')
      expect(button).not.toHaveTextContent('Review')
      expect(button.getAttribute('aria-label') ?? '').not.toMatch(/review/i)
      cleanup()
    }
  })

  it('keeps "Review" for a state that can be trusted', () => {
    render(<FolderTrustBanner {...props()} />)
    expect(screen.getByTestId('folder-trust-review')).toHaveTextContent('Review')
    expect(screen.getByTestId('folder-trust-review').getAttribute('aria-label')).toBe("Review this folder's project settings")
  })

  it('the read-only dialog is not titled as a trust question; the actionable one is', () => {
    for (const entry of [incomplete, sessionBound]) {
      openIt(entry)
      expect(screen.queryByText("Trust this folder's project settings?")).toBeNull()
      cleanup()
    }
    openIt(untrusted)
    expect(screen.getByText("Trust this folder's project settings?")).toBeInTheDocument()
  })

  it('an incomplete review says so before any inventory, lists the hard reasons, and names the next step', () => {
    const dialog = openIt(incomplete)
    const why = within(dialog).getByTestId('folder-trust-incomplete')
    expect(why).toHaveTextContent('could not be reviewed completely')
    expect(why).toHaveTextContent(HARD)
    expect(why).not.toHaveTextContent(SOFT)
    expect(why).toHaveTextContent('switch to another session and back after a few seconds')
    // The explanation comes before the inventory in document order.
    const details = within(dialog).getByTestId('folder-trust-details')
    expect(why.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Soft notes stay with the inventory, in the details area.
    expect(within(details).getByTestId('folder-trust-warnings')).toHaveTextContent(SOFT)
    expect(within(details).getByTestId('folder-trust-warnings')).not.toHaveTextContent(HARD)
    expect(within(dialog).queryByTestId('folder-trust-confirm')).toBeNull()
  })

  it('"N more problems not shown" is a hard reason; "N more MCP servers not shown" is a note', () => {
    const dialog = openIt({ ...untrusted, summary: { ...summary, untrustable: true, warnings: ['3 more problems not shown', '10 more MCP servers not shown'] } })
    expect(within(dialog).getByTestId('folder-trust-incomplete')).toHaveTextContent('3 more problems not shown')
    expect(within(dialog).getByTestId('folder-trust-incomplete')).not.toHaveTextContent('MCP servers not shown')
    expect(within(dialog).getByTestId('folder-trust-warnings')).toHaveTextContent('10 more MCP servers not shown')
  })

  it('an incomplete review with no hooks does not claim there are no commands, and does not talk about trusting (#9516)', () => {
    const empty = { ...summary, mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [], hasCommandBearingFiles: false }
    const dialog = openIt({ ...untrusted, summary: { ...empty, untrustable: true, warnings: [HARD] } })
    const text = within(dialog).getByTestId('folder-trust-no-commands')
    expect(text).toHaveTextContent('No commands found in the files that could be read.')
    expect(text.textContent ?? '').not.toContain('trusting loads')
    expect(text.textContent ?? '').not.toContain('CLAUDE.md')
  })

  it('a trustable review with no hooks keeps the original inventory text (#9516)', () => {
    const empty = { ...summary, mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [], hasCommandBearingFiles: false }
    const dialog = openIt({ ...untrusted, summary: empty })
    expect(within(dialog).getByTestId('folder-trust-no-commands').textContent)
      .toBe("No commands found; trusting loads this folder's CLAUDE.md, rules and other project settings.")
  })

  it('a session-bound client is told trust is decided from the owner\'s own dashboard or desktop app, and has no inventory', () => {
    const dialog = openIt(sessionBound)
    expect(within(dialog).getByTestId('folder-trust-owner-only')).toHaveTextContent("your own Chroxy dashboard or desktop app")
    expect(within(dialog).queryByTestId('folder-trust-incomplete')).toBeNull()
    expect(within(dialog).queryByTestId('folder-trust-details')).toBeNull()
    expect(within(dialog).queryByTestId('folder-trust-summary')).toBeNull()
    expect(within(dialog).queryByTestId('folder-trust-confirm')).toBeNull()
  })

  it('the inventory sits in a bounded, closed details area; the explanation and footer are outside it', () => {
    const dialog = openIt(incomplete)
    const details = within(dialog).getByTestId('folder-trust-details')
    expect(details.tagName).toBe('DETAILS')
    expect(details.hasAttribute('open')).toBe(false)
    expect(within(details).getByTestId('folder-trust-summary')).toBeInTheDocument()
    expect(within(details).getByTestId('folder-trust-summary-scroll').style.overflowY).toBe('auto')
    for (const id of ['folder-trust-incomplete', 'folder-trust-readonly', 'folder-trust-cancel']) {
      expect(details.contains(within(dialog).getByTestId(id))).toBe(false)
    }
  })

  it('the closed details row keeps its disclosure marker and a 44px floor', () => {
    const dialog = openIt(incomplete)
    const toggle = within(dialog).getByTestId('folder-trust-details-toggle')
    expect(toggle.tagName).toBe('SUMMARY')
    // Any other display value removes the triangle in Chromium and Safari.
    expect(toggle.style.display).toBe('list-item')
    expect(toggle).toHaveStyle({ minHeight: '44px' })
  })

  it('a read-only dialog does not say when a change applies', () => {
    for (const entry of [incomplete, sessionBound]) {
      const dialog = openIt(entry)
      expect(within(dialog).queryByTestId('folder-trust-applies')).toBeNull()
      cleanup()
    }
  })

  it('the actionable dialog still has Trust this folder, the warning line and the timing text, and sends its digest', () => {
    const onTrust = vi.fn()
    render(<FolderTrustBanner {...props({ onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-applies')).toBeInTheDocument()
    expect(screen.queryByTestId('folder-trust-incomplete')).toBeNull()
    expect(screen.queryByTestId('folder-trust-owner-only')).toBeNull()
    expect(screen.queryByTestId('folder-trust-details')).toBeNull()
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledWith(digest)
  })
})

describe('<FolderTrustBanner> dialog Tab order (#9766)', () => {
  const stops = () => getTabbables(screen.getByRole('dialog')).map((n) => n.getAttribute('data-testid'))
  const newer: FolderTrustEntry = { ...untrusted, digest: 'd'.repeat(64) }

  it('the summary region is a named Tab stop between the heading and the buttons', () => {
    render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    const region = screen.getByTestId('folder-trust-summary-scroll')
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(region.getAttribute('aria-label')).toBe('What was found')
    expect(stops()).toEqual(['folder-trust-summary-scroll', 'folder-trust-cancel', 'folder-trust-confirm'])
  })

  it('the region is still a stop when the "folder changed" notice and its Reload button come first', () => {
    const { rerender } = render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    rerender(<FolderTrustBanner {...props({ entry: newer })} />)
    expect(stops()).toEqual(['folder-trust-reload', 'folder-trust-summary-scroll', 'folder-trust-cancel'])
  })
})

// --- worktrees that share their main folder's approval (#10311) ---

const COPY = 'c'.repeat(64)
const MAIN_DIGEST = 'd'.repeat(64)
const MAIN_COPY = 'e'.repeat(64)
const MAIN = '/Users/me/Projects/chroxy'
const noRefusals = { counts: {}, copyRefusals: [] }
const mainReview = (over: Record<string, unknown> = {}) => ({
  path: MAIN, digest: MAIN_DIGEST, copyDigest: MAIN_COPY, summary, copySummary: noRefusals, ...over,
}) as NonNullable<FolderTrustEntry['mainReview']>
const wt = (reason: string, over: Record<string, unknown> = {}): FolderTrustEntry => ({
  ...untrusted, copyDigest: COPY, copyOf: MAIN,
  copyMismatch: { reason, files: [], count: 0 } as FolderTrustEntry['copyMismatch'],
  mainReview: mainReview(), ...over,
}) as FolderTrustEntry
const trustedCopy: FolderTrustEntry = {
  ...trusted, via: 'copy', copyOf: MAIN, approvedAt: '2026-12-31T08:00:00.000Z',
}

describe('<FolderTrustBanner> trusted worktree', () => {
  it('says it matches main, with both ways to stop trusting', () => {
    const onUntrust = vi.fn()
    render(<FolderTrustBanner {...props({ entry: trustedCopy, onUntrust })} />)
    expect(screen.getByTestId('folder-trust-trusted')).toHaveTextContent('Trusted: matches chroxy (approved 2026-12-31)')
    expect(screen.queryByTestId('folder-trust-untrust')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: "Stop trusting this worktree's project settings" }))
    expect(onUntrust).toHaveBeenLastCalledWith('copy')
    const main = screen.getByTestId('folder-trust-untrust-main')
    expect(main).toHaveTextContent('Stop trusting chroxy')
    expect(main.getAttribute('aria-label')).toBe(`Stop trusting chroxy, main folder ${MAIN}`)
    expect(screen.getByTestId('folder-trust-copy-path')).toHaveTextContent(MAIN)
    fireEvent.click(main)
    expect(onUntrust).toHaveBeenLastCalledWith('main')
  })
  it('keeps the applies-from wording', () => {
    render(<FolderTrustBanner {...props({ entry: { ...trustedCopy, appliesFrom: 'restart' } })} />)
    expect(screen.getByTestId('folder-trust-applies')).toHaveTextContent('Restart the session to apply')
  })
  it('a directly trusted folder and an older server look as today', () => {
    const onUntrust = vi.fn()
    render(<FolderTrustBanner {...props({ entry: { ...trusted, via: 'direct' }, onUntrust })} />)
    expect(screen.getByTestId('folder-trust-trusted')).toHaveTextContent('Project settings for this folder are trusted.')
    expect(screen.queryByTestId('folder-trust-untrust-copy')).toBeNull()
    fireEvent.click(screen.getByTestId('folder-trust-untrust'))
    expect(onUntrust).toHaveBeenCalledWith()
  })
  it('lists the worktrees that keep their own approval', () => {
    render(<FolderTrustBanner {...props({ entry: trusted, notice: '1 worktree keeps its own approval: /w/a' })} />)
    expect(screen.getByTestId('folder-trust-notice')).toHaveTextContent('1 worktree keeps its own approval: /w/a')
  })
})

describe('<FolderTrustBanner> untrusted worktree, by reason', () => {
  const banner = (entry: FolderTrustEntry, extra = {}) => render(<FolderTrustBanner {...props({ entry, ...extra })} />)
  const file = (path: string) => ({ ns: 'rel', path, change: 'changed' })

  it('copy_differs names one file and the rest, and trusts the worktree directly with its own digest pair', () => {
    const onTrust = vi.fn()
    banner(wt('copy_differs', { copyMismatch: { reason: 'copy_differs', files: [file('CLAUDE.md'), file('.claude/a.md')], count: 3 } }), { onTrust })
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent('Not trusted: this worktree changes CLAUDE.md and 2 more')
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    const dialog = screen.getByTestId('folder-trust-dialog')
    expect(within(dialog).getByTestId('folder-trust-copy-files')).toHaveTextContent('CLAUDE.md (changed)')
    expect(within(dialog).getByTestId('folder-trust-copy-files-more')).toHaveTextContent('and 1 more')
    expect(screen.queryByTestId('folder-trust-review-main')).toBeNull()
    expect(screen.getByTestId('folder-trust-confirm')).toHaveTextContent('Trust this worktree')
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledTimes(1)
    expect(onTrust).toHaveBeenCalledWith(digest, { copyDigest: COPY })
  })

  it('approval_stale: Approve again shows main, its path and the changed files, and sends main\'s digests with target main', () => {
    const onTrust = vi.fn()
    banner(wt('approval_stale', { copyMismatch: { reason: 'approval_stale', files: [file('CLAUDE.md')], count: 1 } }), { onTrust })
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    const again = screen.getByTestId('folder-trust-review-main')
    expect(again).toHaveTextContent('Approve chroxy again')
    fireEvent.click(again)
    const dialog = screen.getByTestId('folder-trust-dialog')
    expect(within(dialog).getByTestId('folder-trust-main-path')).toHaveTextContent(MAIN)
    expect(within(dialog).getByTestId('folder-trust-copy-files')).toHaveTextContent('What changed in chroxy since you approved it')
    expect(within(dialog).getByTestId('folder-trust-copy-files')).toHaveTextContent('CLAUDE.md (changed)')
    expect(screen.queryByTestId('folder-trust-review-main')).toBeNull()
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(screen.getByTestId('folder-trust-confirm')).toHaveTextContent('Approve chroxy again')
    expect(onTrust).toHaveBeenCalledTimes(1)
    expect(onTrust).toHaveBeenCalledWith(MAIN_DIGEST, { copyDigest: MAIN_COPY, target: 'main' })
  })

  it('policy_old asks to approve main again once', () => {
    banner(wt('policy_old'))
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent('Approve chroxy again once to include them.')
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-review-main')).toHaveTextContent('Approve chroxy again')
  })

  it('main_untrusted offers reviewing and then approving main', () => {
    const onTrust = vi.fn()
    banner(wt('main_untrusted'), { onTrust })
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent('Not trusted: chroxy is not trusted.')
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-review-main'))
    expect(screen.getByTestId('folder-trust-confirm')).toHaveTextContent('Approve chroxy')
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledWith(MAIN_DIGEST, { copyDigest: MAIN_COPY, target: 'main' })
  })

  it.each([
    ['runs_commands', "Not trusted automatically: this repo's settings run commands (hooks or MCP servers)."],
    ['unverifiable', 'Not trusted automatically: this repo has a setting that Chroxy cannot check.'],
  ])('%s offers trusting the worktree and never main', (reason, text) => {
    banner(wt(reason))
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent(text)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.queryByTestId('folder-trust-review-main')).toBeNull()
    expect(screen.getByTestId('folder-trust-confirm')).toHaveTextContent('Trust this worktree')
  })

  it('denied says so and offers Trust again', () => {
    const onTrust = vi.fn()
    banner(wt('denied'), { onTrust })
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent('You stopped trusting this worktree.')
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-confirm')).toHaveTextContent('Trust again')
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledWith(digest, { copyDigest: COPY })
  })

  it('scan_error says it could not be checked', () => {
    banner(wt('scan_error'))
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent('Not trusted: this worktree could not be checked.')
  })

  it('without copyOf it shows today\'s text and actions whatever the reason', () => {
    for (const reason of ['copy_differs', 'denied', 'not_a_worktree', 'runs_commands']) {
      const { unmount } = banner(wt(reason, { copyOf: undefined, mainReview: undefined }))
      expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent("This folder's project settings are not loaded.")
      fireEvent.click(screen.getByTestId('folder-trust-review'))
      expect(screen.getByTestId('folder-trust-confirm')).toHaveTextContent('Trust this folder')
      expect(screen.queryByTestId('folder-trust-review-main')).toBeNull()
      unmount()
    }
  })

  it('not_a_worktree and an unknown future reason fall back to today\'s text even with copyOf', () => {
    for (const reason of ['not_a_worktree', 'brand_new_reason']) {
      const { unmount } = banner(wt(reason))
      expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent("This folder's project settings are not loaded.")
      unmount()
    }
  })

  it('an older server (no new fields) sends the digest alone, as today', () => {
    const onTrust = vi.fn()
    render(<FolderTrustBanner {...props({ onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust.mock.calls).toEqual([[digest]])
  })

  it('a long path wraps instead of widening the banner', () => {
    banner(wt('approval_stale', { copyOf: `/${'very-long-folder-name/'.repeat(12)}main` }))
    expect(screen.getByTestId('folder-trust-copy-notice').style.overflowWrap).toBe('anywhere')
  })

  it('keeps the applies-from wording in a worktree review', () => {
    banner(wt('copy_differs'))
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-applies')).toHaveTextContent('Restart the session to apply')
  })
})

describe('<FolderTrustBanner> stale worktree review', () => {
  const open = (entry: FolderTrustEntry, onTrust = vi.fn()) => {
    const view = render(<FolderTrustBanner {...props({ entry, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    return { ...view, onTrust }
  }
  const blocked = (onTrust: ReturnType<typeof vi.fn>) => {
    expect(screen.getByTestId('folder-trust-changed')).toBeInTheDocument()
    expect(screen.getByTestId('folder-trust-confirm')).toBeDisabled()
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).not.toHaveBeenCalled()
  }

  it('blocks when only the copy digest changes', () => {
    const base = wt('copy_differs')
    const { rerender, onTrust } = open(base)
    rerender(<FolderTrustBanner {...props({ entry: { ...base, copyDigest: 'f'.repeat(64) }, onTrust })} />)
    blocked(onTrust)
  })

  it('blocks when a copy digest appears on a review that had none', () => {
    const base = { ...untrusted } as FolderTrustEntry
    const { rerender, onTrust } = open(base)
    rerender(<FolderTrustBanner {...props({ entry: { ...base, copyDigest: COPY }, onTrust })} />)
    blocked(onTrust)
  })

  it('Reload takes the new review and approving then sends the new pair', () => {
    const base = wt('copy_differs')
    const { rerender, onTrust } = open(base)
    const newer = { ...base, copyDigest: 'f'.repeat(64) }
    rerender(<FolderTrustBanner {...props({ entry: newer, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-reload'))
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledWith(digest, { copyDigest: 'f'.repeat(64) })
  })

  it('in main\'s review, blocks when either half of main\'s pair changes', () => {
    for (const changedHalf of [{ digest: 'f'.repeat(64) }, { copyDigest: 'f'.repeat(64) }]) {
      const base = wt('approval_stale')
      const onTrust = vi.fn()
      const { rerender, unmount } = render(<FolderTrustBanner {...props({ entry: base, onTrust })} />)
      fireEvent.click(screen.getByTestId('folder-trust-review'))
      fireEvent.click(screen.getByTestId('folder-trust-review-main'))
      rerender(<FolderTrustBanner {...props({ entry: { ...base, mainReview: mainReview(changedHalf) }, onTrust })} />)
      blocked(onTrust)
      unmount()
    }
  })

  it('main\'s review is not blocked by a change in the worktree\'s own pair', () => {
    const base = wt('approval_stale')
    const onTrust = vi.fn()
    const { rerender } = render(<FolderTrustBanner {...props({ entry: base, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-review-main'))
    rerender(<FolderTrustBanner {...props({ entry: { ...base, digest: 'f'.repeat(64), copyDigest: 'f'.repeat(64) }, onTrust })} />)
    expect(screen.queryByTestId('folder-trust-changed')).toBeNull()
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust).toHaveBeenCalledWith(MAIN_DIGEST, { copyDigest: MAIN_COPY, target: 'main' })
  })
})

describe('<FolderTrustBanner> copy refusals in a review', () => {
  const refusals = { counts: {}, copyRefusals: [{ reason: 'hooks' }] }
  it('a plain folder\'s review says its worktrees still need their own approval', () => {
    render(<FolderTrustBanner {...props({ entry: { ...untrusted, copyDigest: COPY, copySummary: refusals } })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-copy-refusals')).toHaveTextContent('Its worktrees will still need their own approval.')
  })
  it('says nothing without refusals or from an older server', () => {
    render(<FolderTrustBanner {...props({ entry: { ...untrusted, copyDigest: COPY, copySummary: noRefusals } })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.queryByTestId('folder-trust-copy-refusals')).toBeNull()
  })
  it('main\'s review shows it too', () => {
    render(<FolderTrustBanner {...props({ entry: wt('main_untrusted', { mainReview: mainReview({ copySummary: refusals }) }) })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.queryByTestId('folder-trust-copy-refusals')).toBeNull()
    fireEvent.click(screen.getByTestId('folder-trust-review-main'))
    expect(screen.getByTestId('folder-trust-copy-refusals')).toBeInTheDocument()
  })
})

describe('<FolderTrustBanner> main can no longer be reviewed (blocker)', () => {
  const openMain = (onTrust = vi.fn(), over: Record<string, unknown> = {}) => {
    const base = wt('approval_stale', over)
    const view = render(<FolderTrustBanner {...props({ entry: base, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-review-main'))
    return { ...view, base, onTrust }
  }
  const expectGone = (onTrust: ReturnType<typeof vi.fn>) => {
    expect(screen.getByTestId('folder-trust-main-gone')).toHaveTextContent("chroxy's state changed, so it can't be approved from here now. Close this and look again.")
    expect(screen.queryByTestId('folder-trust-confirm')).toBeNull()
    expect(screen.queryByTestId('folder-trust-reload')).toBeNull()
    expect(screen.queryByTestId('folder-trust-summary')).toBeNull()
    expect(screen.getByTestId('folder-trust-cancel')).toHaveTextContent('Close')
    expect(onTrust).not.toHaveBeenCalled()
  }

  it('without a mainReview, Reload never shows the worktree\'s review under main\'s title', () => {
    const { rerender, base, onTrust } = openMain()
    rerender(<FolderTrustBanner {...props({ entry: { ...base, mainReview: undefined }, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-reload'))
    expectGone(onTrust)
  })

  it('when the reason becomes runs_commands, Reload offers no approval of main', () => {
    const { rerender, base, onTrust } = openMain()
    rerender(<FolderTrustBanner {...props({ entry: { ...base, copyMismatch: { reason: 'runs_commands', files: [], count: 0 } }, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-reload'))
    expectGone(onTrust)
  })

  it('Close closes the dialog', () => {
    const { rerender, base, onTrust } = openMain()
    rerender(<FolderTrustBanner {...props({ entry: { ...base, mainReview: undefined }, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-reload'))
    fireEvent.click(screen.getByTestId('folder-trust-cancel'))
    expect(screen.queryByTestId('folder-trust-dialog')).toBeNull()
  })
})

describe('<FolderTrustBanner> dead ends, short names, notice, session change', () => {
  it.each(['approval_stale', 'policy_old', 'main_untrusted'])('%s without an approvable main says where to approve it', (reason) => {
    render(<FolderTrustBanner {...props({ entry: wt(reason, { mainReview: undefined }) })} />)
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent('Open a session in chroxy to approve it.')
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.queryByTestId('folder-trust-review-main')).toBeNull()
  })

  it('tells two same-named folders apart in text and buttons', () => {
    const entry = { ...trustedCopy, copyOf: '/Users/me/work/app' }
    render(<FolderTrustBanner {...props({ entry, folderPath: '/Users/me/trees/app' })} />)
    expect(screen.getByTestId('folder-trust-copy-trusted')).toHaveTextContent('Trusted: matches work/app')
    expect(screen.getByTestId('folder-trust-untrust-main')).toHaveTextContent('Stop trusting work/app')
    expect(screen.getByTestId('folder-trust-untrust-main').getAttribute('aria-label')).toBe('Stop trusting work/app, main folder /Users/me/work/app')
  })

  it('shows the worktrees that keep their own approval one per line', () => {
    render(<FolderTrustBanner {...props({ entry: trusted, notice: '2 worktrees keep their own approval:\n/w/a\n/w/b' })} />)
    expect(screen.getByTestId('folder-trust-notice').style.whiteSpace).toBe('pre-line')
    expect(screen.getByTestId('folder-trust-notice').textContent).toBe('2 worktrees keep their own approval:\n/w/a\n/w/b')
  })

  it('closes an open review when the session changes', () => {
    const { rerender } = render(<FolderTrustBanner {...props({ entry: untrusted, sessionId: 's1' })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-dialog')).toBeInTheDocument()
    rerender(<FolderTrustBanner {...props({ entry: untrusted, sessionId: 's2' })} />)
    expect(screen.queryByTestId('folder-trust-dialog')).toBeNull()
  })
})

describe('<FolderTrustBanner> coverage, wrapping and reload of main', () => {
  const counts = { claude: 3, instructions: 1, mcp: 0, imports: 2 }
  const refused = { counts, copyRefusals: [{ reason: 'runs_commands', path: '/p/.claude/settings.json' }] }

  it('shows the compared set and each refusal with its path in a plain folder\'s review', () => {
    render(<FolderTrustBanner {...props({ entry: { ...untrusted, copyDigest: COPY, copySummary: refused } })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-copy-counts')).toHaveTextContent('Its worktrees are compared on 3 Claude files, 1 instruction file, 0 MCP files, 2 imports.')
    expect(screen.getByTestId('folder-trust-copy-refusal')).toHaveTextContent('/p/.claude/settings.json runs commands (hooks, plugins or MCP servers)')
    expect(screen.getByTestId('folder-trust-copy-refusals')).toHaveTextContent('Its worktrees will still need their own approval.')
  })

  it('shows nothing about copies from an older server', () => {
    render(<FolderTrustBanner {...props()} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.queryByTestId('folder-trust-copy-coverage')).toBeNull()
  })

  it('main\'s review promises matching worktrees only without refusals', () => {
    for (const [copySummary, promised] of [[{ counts, copyRefusals: [] }, true], [refused, false]] as const) {
      const { unmount } = render(<FolderTrustBanner {...props({ entry: wt('approval_stale', { mainReview: mainReview({ copySummary }) }) })} />)
      fireEvent.click(screen.getByTestId('folder-trust-review'))
      fireEvent.click(screen.getByTestId('folder-trust-review-main'))
      expect(screen.getByTestId('folder-trust-warning').textContent?.includes('matching worktrees are then trusted too')).toBe(promised)
      unmount()
    }
  })

  it('Reload after main\'s pair changed, then confirm, sends main\'s NEW pair with target main', () => {
    const base = wt('approval_stale')
    const onTrust = vi.fn()
    const { rerender } = render(<FolderTrustBanner {...props({ entry: base, onTrust })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-review-main'))
    const newer = { ...base, mainReview: mainReview({ digest: '1'.repeat(64), copyDigest: '2'.repeat(64) }) }
    rerender(<FolderTrustBanner {...props({ entry: newer, onTrust })} />)
    expect(screen.getByTestId('folder-trust-confirm')).toBeDisabled()
    fireEvent.click(screen.getByTestId('folder-trust-reload'))
    fireEvent.click(screen.getByTestId('folder-trust-confirm'))
    expect(onTrust.mock.calls).toEqual([['1'.repeat(64), { copyDigest: '2'.repeat(64), target: 'main' }]])
  })

  it('an unreviewable main says so instead of sending the owner elsewhere', () => {
    render(<FolderTrustBanner {...props({ entry: wt('approval_stale', { mainReview: mainReview({ summary: { ...summary, untrustable: true } }) }) })} />)
    expect(screen.getByTestId('folder-trust-banner')).toHaveTextContent('chroxy could not be reviewed completely, so it cannot be approved from here.')
  })

  it('the banners wrap: scoped class, full-width path and notes, buttons that may wrap', () => {
    render(<FolderTrustBanner {...props({ entry: trustedCopy, notice: 'x' })} />)
    const chip = screen.getByTestId('folder-trust-trusted')
    expect(chip.className).toContain('folder-trust-chip')
    expect(screen.getByTestId('folder-trust-copy-path').className).toContain('folder-trust-chip-path')
    expect(screen.getByTestId('folder-trust-notice').className).toContain('folder-trust-chip-note')
    expect(screen.getByTestId('folder-trust-untrust-main').style.marginLeft).toBe('0px')
    cleanup()
    render(<FolderTrustBanner {...props({ entry: wt('approval_stale') })} />)
    expect(screen.getByTestId('folder-trust-banner').className).toContain('folder-trust-chip')
  })
})

describe('<FolderTrustBanner> "No commands found" beside command refusals', () => {
  const quiet = { ...untrusted, summary: { ...summary, hasCommandBearingFiles: false, mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [] } } as FolderTrustEntry
  const withRefusals = (copyRefusals: { reason: string; path?: string }[]) => ({ ...quiet, copyDigest: COPY, copySummary: { counts: {}, copyRefusals } }) as FolderTrustEntry
  it('is hidden when the refusals include runs_commands, in a plain folder\'s review and in main\'s', () => {
    render(<FolderTrustBanner {...props({ entry: withRefusals([{ reason: 'runs_commands', path: '/p/.claude/settings.json' }]) })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.queryByTestId('folder-trust-no-commands')).toBeNull()
    cleanup()
    const stale = wt('approval_stale', { summary: quiet.summary, mainReview: mainReview({ summary: quiet.summary, copySummary: { counts: {}, copyRefusals: [{ reason: 'runs_commands', path: '/p/x' }] } }) })
    render(<FolderTrustBanner {...props({ entry: stale })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    fireEvent.click(screen.getByTestId('folder-trust-review-main'))
    expect(screen.queryByTestId('folder-trust-no-commands')).toBeNull()
  })
  it('is shown without such refusals (also with an unverifiable one)', () => {
    for (const refusals of [[], [{ reason: 'unverifiable', path: '/p/CLAUDE.md' }]]) {
      const { unmount } = render(<FolderTrustBanner {...props({ entry: withRefusals(refusals) })} />)
      fireEvent.click(screen.getByTestId('folder-trust-review'))
      expect(screen.getByTestId('folder-trust-no-commands')).toBeInTheDocument()
      unmount()
    }
  })
  it('names the instruction file whose import could not be checked', () => {
    render(<FolderTrustBanner {...props({ entry: withRefusals([{ reason: 'unverifiable', path: '/p/CLAUDE.md' }]) })} />)
    fireEvent.click(screen.getByTestId('folder-trust-review'))
    expect(screen.getByTestId('folder-trust-copy-refusal')).toHaveTextContent('/p/CLAUDE.md has content that Chroxy cannot check, such as an import')
  })
})
