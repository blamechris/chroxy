import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SidebarMcpView } from './SidebarMcpView'
import { useConnectionStore } from '../store/connection'
import { createEmptySessionState } from '../store/utils'
import { clearPendingMcpServerOps, handleMessage } from '../store/message-handler'

// Real store, real wire serialization and reply dispatch. Both sessions have
// the same server name AND scope, so neither can accidentally reset a row.
const server = { name: 'filesystem', status: 'connected', scope: 'project' as const }
const initialState = useConnectionStore.getState()
let sent: Array<Record<string, unknown>>
let socket: WebSocket

beforeEach(() => {
  sent = []
  socket = {
    readyState: WebSocket.OPEN,
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
  } as unknown as WebSocket
  useConnectionStore.setState({
    socket,
    activeSessionId: 'session-a',
    sessions: [
      { sessionId: 'session-a', name: 'Session A' },
      { sessionId: 'session-b', name: 'Session B' },
    ] as typeof initialState.sessions,
    sessionStates: {
      'session-a': { ...createEmptySessionState(), mcpServers: [server] },
      'session-b': { ...createEmptySessionState(), mcpServers: [{ ...server }] },
    },
    mcpConfigForbiddenNonPrimary: false,
  })
})

afterEach(() => {
  cleanup()
  clearPendingMcpServerOps()
  useConnectionStore.setState(initialState, true)
})

function switchTo(sessionId = 'session-b') {
  act(() => { expect(useConnectionStore.getState().switchSession(sessionId)).toBe(true) })
}

function openRemove() {
  fireEvent.click(screen.getByTestId('sidebar-mcp-view-remove-filesystem'))
}

function startRemove() {
  openRemove()
  fireEvent.click(screen.getByTestId('sidebar-mcp-view-remove-confirm-btn-filesystem'))
}

function openAdd(name = 'new-server') {
  fireEvent.click(screen.getByTestId('add-mcp-server-open'))
  fireEvent.change(screen.getByTestId('add-mcp-server-name'), { target: { value: name } })
  fireEvent.change(screen.getByTestId('add-mcp-server-command'), { target: { value: 'npx' } })
}

function mutation(op: 'add' | 'remove') {
  const requests = sent.filter((frame) => frame.type === `${op}_mcp_server`)
  expect(requests).toHaveLength(1)
  const request = requests[0]!
  expect(request.sessionId).toBe('session-a')
  return request
}

function reply(request: Record<string, unknown>, ok: boolean) {
  act(() => handleMessage(ok ? {
    type: 'mcp_servers', sessionId: 'session-a', requestId: request.requestId,
    // A removal may promote a same-named definition, so keep the row present.
    servers: request.type === 'add_mcp_server' ? [server, { name: request.name, status: 'connected' }] : [server],
  } : {
    type: 'error', sessionId: 'session-a', requestId: request.requestId,
    code: 'MCP_SERVER_NOT_FOUND', message: 'Session A operation failed',
  }, { socket, url: 'ws://localhost/ws', token: '', isReconnect: false, silent: false }))
}

describe('MCP UI session ownership (#10248)', () => {
  it('closes the old removal confirmation without sending a removal to B', () => {
    render(<SidebarMcpView />)
    openRemove()
    switchTo()
    expect(screen.queryByTestId('sidebar-mcp-view-remove-confirm-filesystem')).toBeNull()
    expect(sent.filter((frame) => frame.type === 'remove_mcp_server')).toHaveLength(0)
    switchTo('session-a')
    expect(screen.queryByTestId('sidebar-mcp-view-remove-confirm-filesystem')).toBeNull()
  })

  it('does not carry a pending removal spinner into B', () => {
    render(<SidebarMcpView />)
    startRemove()
    expect(screen.getByText('Removing…')).toBeInTheDocument()
    switchTo()
    expect(screen.queryByText('Removing…')).toBeNull()
    expect(screen.queryByTestId('sidebar-mcp-view-remove-confirm-filesystem')).toBeNull()
    mutation('remove')
  })

  it.each([true, false])('ignores a late removal reply (ok=%s) in B', (ok) => {
    render(<SidebarMcpView />)
    startRemove()
    switchTo()
    reply(mutation('remove'), ok)
    expect(screen.queryByTestId('sidebar-mcp-view-remove-confirm-filesystem')).toBeNull()
    expect(screen.queryByText('Session A operation failed')).toBeNull()
    mutation('remove')
  })

  it('a late successful removal cannot close a new confirmation after A → B → A', () => {
    render(<SidebarMcpView />)
    startRemove()
    switchTo()
    switchTo('session-a')
    openRemove()
    reply(mutation('remove'), true)
    expect(screen.getByTestId('sidebar-mcp-view-remove-confirm-filesystem')).toBeInTheDocument()
    expect(screen.queryByText('Removing…')).toBeNull()
  })

  it('drops an existing removal error on switch', () => {
    render(<SidebarMcpView />)
    startRemove()
    reply(mutation('remove'), false)
    expect(screen.getByText('Session A operation failed')).toBeInTheDocument()
    switchTo()
    expect(screen.queryByText('Session A operation failed')).toBeNull()
  })

  it('closes the add form and clears fields, transport and scope on switch', () => {
    render(<SidebarMcpView />)
    openAdd()
    fireEvent.change(screen.getByTestId('add-mcp-server-scope'), { target: { value: 'project' } })
    fireEvent.change(screen.getByTestId('add-mcp-server-env'), { target: { value: 'EXAMPLE=value' } })
    fireEvent.click(screen.getByTestId('add-mcp-server-transport-remote'))
    fireEvent.change(screen.getByTestId('add-mcp-server-url'), { target: { value: 'https://example.com/mcp' } })
    fireEvent.change(screen.getByTestId('add-mcp-server-headers'), { target: { value: 'Example=value' } })
    switchTo()
    expect(screen.queryByTestId('add-mcp-server-form')).toBeNull()
    fireEvent.click(screen.getByTestId('add-mcp-server-open'))
    expect(screen.getByTestId('add-mcp-server-name')).toHaveValue('')
    expect(screen.getByTestId('add-mcp-server-command')).toHaveValue('')
    expect(screen.getByTestId('add-mcp-server-env')).toHaveValue('')
    expect(screen.getByTestId('add-mcp-server-scope')).toHaveValue('user')
    fireEvent.click(screen.getByTestId('add-mcp-server-transport-remote'))
    expect(screen.getByTestId('add-mcp-server-url')).toHaveValue('')
    expect(screen.getByTestId('add-mcp-server-headers')).toHaveValue('')
    expect(sent.filter((frame) => frame.type === 'add_mcp_server')).toHaveLength(0)
  })

  it('shows the session targeted by the add form', () => {
    render(<SidebarMcpView />)
    openAdd()
    expect(screen.getByTestId('add-mcp-server-target')).toHaveTextContent('Session A')
    switchTo()
    openAdd()
    expect(screen.getByTestId('add-mcp-server-target')).toHaveTextContent('Session B')
  })

  it.each([
    ['session-a', 'session-a'],
    [null, 'No active session'],
  ])('shows the target label fallback with active session %s', (activeSessionId, label) => {
    useConnectionStore.setState({
      activeSessionId,
      sessions: [{ sessionId: 'session-a', name: '' }] as typeof initialState.sessions,
    })
    render(<SidebarMcpView />)
    fireEvent.click(screen.getByTestId('add-mcp-server-open'))
    expect(screen.getByTestId('add-mcp-server-target').textContent).toBe(`Target session: ${label}`)
  })

  it('drops the add spinner and error on switch', () => {
    render(<SidebarMcpView />)
    openAdd()
    fireEvent.click(screen.getByTestId('add-mcp-server-submit'))
    expect(screen.getByText('Adding…')).toBeInTheDocument()
    switchTo()
    expect(screen.queryByText('Adding…')).toBeNull()
    expect(screen.queryByTestId('add-mcp-server-form')).toBeNull()
    reply(mutation('add'), false)
    fireEvent.click(screen.getByTestId('add-mcp-server-open'))
    expect(screen.getByTestId('add-mcp-server-submit')).toBeEnabled()
    expect(screen.queryByTestId('add-mcp-server-error')).toBeNull()
  })

  it.each([true, false])('a late add reply (ok=%s) leaves a fresh B form untouched', (ok) => {
    render(<SidebarMcpView />)
    openAdd()
    fireEvent.click(screen.getByTestId('add-mcp-server-submit'))
    switchTo()
    // Start a fresh draft in B, even if the broken implementation kept A open.
    if (screen.queryByTestId('add-mcp-server-open')) fireEvent.click(screen.getByTestId('add-mcp-server-open'))
    fireEvent.change(screen.getByTestId('add-mcp-server-name'), { target: { value: 'b-draft' } })
    reply(mutation('add'), ok)
    expect(screen.getByTestId('add-mcp-server-name')).toHaveValue('b-draft')
    expect(screen.queryByTestId('add-mcp-server-error')).toBeNull()
    expect(screen.getByTestId('add-mcp-server-submit')).toBeEnabled()
    mutation('add')
  })

  it('drops an existing add error on switch', () => {
    render(<SidebarMcpView />)
    openAdd()
    fireEvent.click(screen.getByTestId('add-mcp-server-submit'))
    reply(mutation('add'), false)
    expect(screen.getByTestId('add-mcp-server-error')).toHaveTextContent('Session A operation failed')
    switchTo()
    expect(screen.queryByTestId('add-mcp-server-error')).toBeNull()
  })

  it('still handles current-session add replies in StrictMode', () => {
    render(<StrictMode><SidebarMcpView /></StrictMode>)
    openAdd()
    fireEvent.click(screen.getByTestId('add-mcp-server-submit'))
    reply(mutation('add'), false)
    expect(screen.getByTestId('add-mcp-server-error')).toHaveTextContent('Session A operation failed')
    expect(screen.getByTestId('add-mcp-server-submit')).toBeEnabled()
  })
})
