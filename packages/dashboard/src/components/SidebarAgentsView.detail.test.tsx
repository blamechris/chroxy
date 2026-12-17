/**
 * #6777 — the Details control on each row of the Agents tab. The store is the
 * real one with a mocked socket; agents are synthetic.
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'
import { useConnectionStore } from '../store/connection'
import { setStore } from '../store/message-handler'
import { SidebarAgentsView } from './SidebarAgentsView'

const sent: Array<{ type: string; [k: string]: unknown }> = []

beforeAll(() => {
  const css = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf-8')
  const style = document.createElement('style')
  style.textContent = css
  document.head.appendChild(style)
})

beforeEach(() => {
  sent.length = 0
  const socket = {
    send: vi.fn((raw: string) => { sent.push(JSON.parse(raw)) }),
    close: vi.fn(),
    readyState: WebSocket.OPEN,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as WebSocket
  useConnectionStore.setState({
    socket, connectionPhase: 'connected', activeSessionId: 's1', agentDetail: null,
    customAgents: [],
  })
  setStore(useConnectionStore)
})
afterEach(() => {
  cleanup()
  useConnectionStore.setState({ socket: null, agentDetail: null, customAgents: [] })
})

function shown(onMention?: (n: string) => void) {
  const ui = render(<SidebarAgentsView onMention={onMention} />)
  act(() => {
    useConnectionStore.setState({
      customAgents: [
        { name: 'reviewer', description: 'Reviews', source: 'project' },
        { name: 'mine', description: '', source: 'user' },
      ],
    })
  })
  return ui
}

describe('Agents tab Details control (#6777)', () => {
  it('gives every row a second button, labelled with the agent, beside the row\'s own', () => {
    shown()
    const details = screen.getByTestId('sidebar-agents-view-details-project-reviewer') as HTMLButtonElement
    expect(details.tagName).toBe('BUTTON')
    expect(details.type).toBe('button')
    expect(details.getAttribute('aria-label')).toBe('Details of reviewer')
    expect(details.textContent).toBe('Details')
    expect(screen.getByTestId('sidebar-agents-view-details-user-mine')).toBeTruthy()
    // The row's own click is untouched.
    expect(screen.getByRole('button', { name: 'Mention reviewer in the message' })).toBeTruthy()
  })

  it('is at least 44 by 44, as the stylesheet resolves it', () => {
    shown()
    const cs = getComputedStyle(screen.getByTestId('sidebar-agents-view-details-project-reviewer'))
    expect(Number.parseFloat(cs.minHeight)).toBeGreaterThanOrEqual(44)
    expect(Number.parseFloat(cs.minWidth)).toBeGreaterThanOrEqual(44)
    // Negative control: an element the rule never reaches has no such floor.
    expect(Number.parseFloat(getComputedStyle(document.body).minHeight || '0') || 0).toBeLessThan(44)
  })

  it('does not mention the agent and opens the dialog, asking for that agent', () => {
    const onMention = vi.fn()
    shown(onMention)
    fireEvent.click(screen.getByTestId('sidebar-agents-view-details-user-mine'))
    expect(onMention).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeTruthy()
    const req = sent.filter(m => m.type === 'get_agent_detail')
    expect(req).toHaveLength(1)
    expect(req[0]).toMatchObject({ name: 'mine', source: 'user', sessionId: 's1' })
  })

  it('the row click still mentions the agent and opens no dialog', () => {
    const onMention = vi.fn()
    shown(onMention)
    fireEvent.click(screen.getByTestId('sidebar-agents-view-row-project-reviewer'))
    expect(onMention).toHaveBeenCalledWith('reviewer')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(sent.filter(m => m.type === 'get_agent_detail')).toHaveLength(0)
  })

  it('Mention in the dialog does what the row click does and closes the dialog', () => {
    const onMention = vi.fn()
    shown(onMention)
    fireEvent.click(screen.getByTestId('sidebar-agents-view-details-project-reviewer'))
    fireEvent.click(screen.getByTestId('agent-detail-mention'))
    expect(onMention).toHaveBeenCalledWith('reviewer')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Close returns focus to the Details button that opened it', () => {
    shown()
    const details = screen.getByTestId('sidebar-agents-view-details-project-reviewer')
    details.focus()
    fireEvent.click(details)
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
    fireEvent.click(screen.getByTestId('agent-detail-close'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(details)
  })

  it('coming back to the session does not bring the dialog (or its request) back', () => {
    shown()
    fireEvent.click(screen.getByTestId('sidebar-agents-view-details-project-reviewer'))
    expect(sent.filter(m => m.type === 'get_agent_detail')).toHaveLength(1)
    act(() => { useConnectionStore.setState({ activeSessionId: 's2' }) })
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => { useConnectionStore.setState({ activeSessionId: 's1' }) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(sent.filter(m => m.type === 'get_agent_detail')).toHaveLength(1)
  })

  it('a session change closes the dialog', () => {
    shown()
    fireEvent.click(screen.getByTestId('sidebar-agents-view-details-project-reviewer'))
    act(() => { useConnectionStore.setState({ activeSessionId: 's2' }) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
