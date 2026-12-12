/**
 * SidebarAgentsView (#6777) — custom agents listed in the sidebar panel slot.
 * Agent entries are synthetic fixtures held in a mocked store.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import type { CustomAgent } from '@chroxy/store-core'
import { SidebarAgentsView, AGENTS_LOAD_TIMEOUT_MS } from './SidebarAgentsView'

const mockFetch = vi.fn()
let mockState: Record<string, unknown> = {}
const freshState = (): Record<string, unknown> => ({
  customAgents: [] as CustomAgent[],
  activeSessionId: 'sess-a',
  connectionPhase: 'connected',
  fetchCustomAgents: mockFetch,
})
vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) => selector(mockState),
}))

const agent = (name: string, source: 'project' | 'user', description = ''): CustomAgent => ({ name, description, source })

/** Deliver an `agent_list` reply: the store replaces the list with a new array. */
function reply(ui: ReturnType<typeof render>, agents: CustomAgent[], onMention?: (n: string) => void) {
  mockState = { ...mockState, customAgents: agents }
  ui.rerender(<SidebarAgentsView onMention={onMention} />)
}

beforeEach(() => {
  vi.useFakeTimers()
  mockState = freshState()
  mockFetch.mockClear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  mockState = freshState()
})

describe('SidebarAgentsView (#6777)', () => {
  it('asks for the list when shown and shows Loading, never the stale list, until the reply', () => {
    mockState = { ...freshState(), customAgents: [agent('old-project-agent', 'project')] }
    const ui = render(<SidebarAgentsView />)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('sidebar-agents-view-loading').textContent).toBe('Loading…')
    expect(screen.queryByText('old-project-agent')).toBeNull()
    reply(ui, [agent('new-agent', 'project')])
    expect(screen.queryByTestId('sidebar-agents-view-loading')).toBeNull()
    expect(screen.getByText('new-agent')).toBeTruthy()
  })

  it('renders project agents before user agents, alphabetical, source in words', () => {
    const ui = render(<SidebarAgentsView />)
    reply(ui, [agent('zed', 'user'), agent('beta', 'project'), agent('alpha', 'user'), agent('alpha-p', 'project')])
    const rows = screen.getAllByRole('button').map(b => b.getAttribute('data-testid')).filter(id => id?.startsWith('sidebar-agents-view-row-'))
    expect(rows).toEqual([
      'sidebar-agents-view-row-project-alpha-p',
      'sidebar-agents-view-row-project-beta',
      'sidebar-agents-view-row-user-alpha',
      'sidebar-agents-view-row-user-zed',
    ])
    expect(screen.getByTestId('sidebar-agents-view-row-project-beta').textContent).toContain('Project')
    expect(screen.getByTestId('sidebar-agents-view-row-user-zed').textContent).toContain('User')
  })

  it('shows both rows when the same name is defined under both sources', () => {
    const ui = render(<SidebarAgentsView />)
    reply(ui, [agent('reviewer', 'user'), agent('reviewer', 'project')])
    expect(screen.getByTestId('sidebar-agents-view-row-project-reviewer')).toBeTruthy()
    expect(screen.getByTestId('sidebar-agents-view-row-user-reviewer')).toBeTruthy()
  })

  it('gives each row the accessible name "Mention <name> in the message"', () => {
    const ui = render(<SidebarAgentsView />)
    reply(ui, [agent('reviewer', 'project')])
    expect(screen.getByRole('button', { name: 'Mention reviewer in the message' })).toBeTruthy()
  })

  it('says what is true when the reply is empty', () => {
    const ui = render(<SidebarAgentsView />)
    reply(ui, [])
    expect(screen.getByTestId('sidebar-agents-view-empty').textContent).toBe(
      'No custom agents. Add a Markdown file under .claude/agents in the project or in your home folder.',
    )
  })

  it('a reply that arrives after the timeout replaces the failure with the list', () => {
    const ui = render(<SidebarAgentsView />)
    act(() => { vi.advanceTimersByTime(AGENTS_LOAD_TIMEOUT_MS + 1) })
    expect(screen.getByTestId('sidebar-agents-view-failed')).toBeTruthy()
    reply(ui, [agent('late', 'project')])
    expect(screen.queryByTestId('sidebar-agents-view-failed')).toBeNull()
    expect(screen.getByText('late')).toBeTruthy()
  })

  it('shows no row of the previous project in the first COMMITTED render after a session change', () => {
    // A layout effect runs in the commit, before any passive effect, so what it
    // records is the first frame the browser could paint.
    const frames: boolean[] = []
    function Probe() {
      useLayoutEffect(() => {
        frames.push(document.querySelector('.sidebar-agents-view-row') !== null)
      })
      return null
    }
    const tree = () => (<><SidebarAgentsView /><Probe /></>)
    const ui = render(tree())
    mockState = { ...mockState, customAgents: [agent('project-a-agent', 'project')] }
    ui.rerender(tree())
    expect(screen.getByText('project-a-agent')).toBeTruthy()
    frames.length = 0
    mockState = { ...mockState, activeSessionId: 'sess-b' }
    ui.rerender(tree())
    expect(frames.length).toBeGreaterThan(0)
    expect(frames[0]).toBe(false)
    expect(screen.queryByText('project-a-agent')).toBeNull()
  })

  it('fails with Retry when no reply arrives, and Retry asks again', () => {
    const ui = render(<SidebarAgentsView />)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    act(() => { vi.advanceTimersByTime(AGENTS_LOAD_TIMEOUT_MS + 1) })
    expect(screen.getByTestId('sidebar-agents-view-failed').textContent).toContain('Could not load custom agents.')
    fireEvent.click(screen.getByTestId('sidebar-agents-view-retry'))
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('sidebar-agents-view-loading')).toBeTruthy()
    reply(ui, [agent('late', 'user')])
    expect(screen.getByText('late')).toBeTruthy()
  })

  it('says so when not connected: its own message, no request, no Retry button', () => {
    mockState = { ...freshState(), connectionPhase: 'reconnecting' }
    const ui = render(<SidebarAgentsView />)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(screen.getByTestId('sidebar-agents-view-offline').textContent).toBe(
      'Not connected. The list reloads when the connection returns.',
    )
    expect(screen.queryByTestId('sidebar-agents-view-retry')).toBeNull()
    expect(screen.queryByTestId('sidebar-agents-view-failed')).toBeNull()
    // The connection returns: Loading, then the rows. The stale list is not shown meanwhile.
    mockState = { ...mockState, connectionPhase: 'connected', customAgents: [agent('stale', 'project')] }
    act(() => { ui.rerender(<SidebarAgentsView />) })
    expect(screen.queryByText('stale')).toBeNull()
    expect(screen.getByTestId('sidebar-agents-view-loading')).toBeTruthy()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    reply(ui, [agent('fresh', 'project')])
    expect(screen.getByText('fresh')).toBeTruthy()
  })

  it('asks again when the active session changes and hides the previous project\'s agents', () => {
    const ui = render(<SidebarAgentsView />)
    reply(ui, [agent('project-a-agent', 'project')])
    expect(screen.getByText('project-a-agent')).toBeTruthy()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    mockState = { ...mockState, activeSessionId: 'sess-b' }
    ui.rerender(<SidebarAgentsView />)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('project-a-agent')).toBeNull()
    expect(screen.getByTestId('sidebar-agents-view-loading')).toBeTruthy()
    reply(ui, [agent('project-b-agent', 'project')])
    expect(screen.getByText('project-b-agent')).toBeTruthy()
  })

  it('renders a description as literal text, never as markup or a link', () => {
    const ui = render(<SidebarAgentsView />)
    reply(ui, [agent('doc', 'project', '<b>bold</b> [site](https://example.test/x)')])
    const row = screen.getByTestId('sidebar-agents-view-row-project-doc')
    expect(row.textContent).toContain('<b>bold</b> [site](https://example.test/x)')
    expect(row.querySelector('b')).toBeNull()
    expect(row.querySelector('a')).toBeNull()
  })

  it('click calls onMention with the agent name; Enter and Space are not suppressed on a native button', () => {
    const onMention = vi.fn()
    const ui = render(<SidebarAgentsView onMention={onMention} />)
    reply(ui, [agent('reviewer', 'project')], onMention)
    const row = screen.getByTestId('sidebar-agents-view-row-project-reviewer') as HTMLButtonElement
    fireEvent.click(row)
    expect(onMention).toHaveBeenCalledWith('reviewer')
    expect(row.tagName).toBe('BUTTON')
    expect(row.type).toBe('button')
    expect(row.disabled).toBe(false)
    expect(row.tabIndex).toBe(0)
    // jsdom does not turn a keydown into a click; what we can prove is that no
    // handler cancels the keys a native button activates on.
    expect(fireEvent.keyDown(row, { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(row, { key: ' ' })).toBe(true)
    expect(fireEvent.keyUp(row, { key: ' ' })).toBe(true)
  })
})
