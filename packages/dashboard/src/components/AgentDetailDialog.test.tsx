/**
 * AgentDetailDialog (#6777) — the real store and the real message handler, a
 * mocked socket, synthetic agent definitions.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useState } from 'react'
import { render, cleanup, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { useConnectionStore } from '../store/connection'
import { handleMessage, setStore } from '../store/message-handler'
import { writeText } from '../utils/clipboard'
import { AgentDetailDialog, AGENT_DETAIL_TIMEOUT_MS } from './AgentDetailDialog'

vi.mock('../utils/clipboard', () => ({ writeText: vi.fn() }))
const mockWriteText = vi.mocked(writeText)

interface Sent { type: string; [k: string]: unknown }
let sent: Sent[]

function socket(readyState: number = WebSocket.OPEN): WebSocket {
  return {
    send: vi.fn((raw: string) => { sent.push(JSON.parse(raw) as Sent) }),
    close: vi.fn(),
    readyState,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as WebSocket
}

const ctx = () => ({ url: 'wss://t', token: 'tok', socket: useConnectionStore.getState().socket, isReconnect: false, silent: false })
const lastRequest = () => sent.filter(m => m.type === 'get_agent_detail').slice(-1)[0] as Sent

function reply(over: Record<string, unknown> = {}, req: Sent = lastRequest()) {
  act(() => {
    handleMessage({
      type: 'agent_detail', name: req.name, source: req.source, requestId: req.requestId, sessionId: req.sessionId,
      description: 'Reviews code', tools: ['Read', 'Grep'], model: 'sonnet', body: 'You review.', truncated: false,
      ...over,
    }, ctx() as never)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  mockWriteText.mockReset()
  useConnectionStore.setState({ socket: socket(), connectionPhase: 'connected', activeSessionId: 's1', agentDetail: null })
  setStore(useConnectionStore)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, agentDetail: null })
})

function open(props: Partial<React.ComponentProps<typeof AgentDetailDialog>> = {}) {
  const onClose = vi.fn()
  const onMention = vi.fn()
  const ui = render(<AgentDetailDialog name="reviewer" source="project" onClose={onClose} onMention={onMention} {...props} />)
  return { ui, onClose, onMention }
}

describe('AgentDetailDialog (#6777)', () => {
  it('asks for the agent by name and source with a nonce and the session, and shows Loading', () => {
    open()
    const req = lastRequest()
    expect(req).toMatchObject({ type: 'get_agent_detail', name: 'reviewer', source: 'project', sessionId: 's1' })
    expect(typeof req.requestId).toBe('string')
    expect(screen.getByTestId('agent-detail-loading').textContent).toBe('Loading…')
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('shows name, where it comes from, description, tools, model and the system prompt', () => {
    open()
    reply()
    expect(screen.getByRole('dialog').textContent).toContain('reviewer')
    expect(screen.getByTestId('agent-detail-source').textContent).toBe('Project agent')
    expect(screen.getByTestId('agent-detail-description').textContent).toBe('Reviews code')
    expect(screen.getByTestId('agent-detail-tools').textContent).toBe('ReadGrep')
    expect(screen.getByTestId('agent-detail-model').textContent).toBe('sonnet')
    expect(screen.getByTestId('agent-detail-body').textContent).toBe('You review.')
    expect(screen.queryByTestId('agent-detail-truncated')).toBeNull()
    expect(screen.queryByTestId('agent-detail-loading')).toBeNull()
  })

  it('says a user agent is the user\'s own', () => {
    open({ source: 'user' })
    expect(screen.getByTestId('agent-detail-source').textContent).toBe('Your agent')
  })

  it('says it inherits every tool and the session\'s model when the header names none', () => {
    open()
    const req = lastRequest()
    act(() => {
      handleMessage({ type: 'agent_detail', name: 'reviewer', source: 'project', requestId: req.requestId, sessionId: 's1', description: '', body: 'x', truncated: false }, ctx() as never)
    })
    expect(screen.getByTestId('agent-detail-tools').textContent).toBe('Inherits every tool.')
    expect(screen.getByTestId('agent-detail-model').textContent).toBe("Inherits the session's model.")
    expect(screen.getByTestId('agent-detail-description').textContent).toBe('No description.')
  })

  it('notes when the system prompt was cut', () => {
    open()
    reply({ truncated: true })
    expect(screen.getByTestId('agent-detail-truncated').textContent).toContain('only the start is shown')
  })

  it('renders text from the file as text, never as markup or a link', () => {
    open()
    reply({
      description: '<img src=x onerror=alert(1)> [site](https://example.test/x)',
      tools: ['<b>Read</b>'],
      model: '<i>m</i>',
      body: '<script>alert(1)</script>\n# not a heading\n[link](https://example.test)',
    })
    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('img, script, b, i, h1, a')).toBeNull()
    expect(screen.getByTestId('agent-detail-body').textContent).toBe('<script>alert(1)</script>\n# not a heading\n[link](https://example.test)')
    expect(screen.getByTestId('agent-detail-tools').textContent).toBe('<b>Read</b>')
    expect(screen.getByTestId('agent-detail-description').textContent).toContain('<img src=x onerror=alert(1)>')
  })

  it('puts the system prompt in a scrollable, focusable, selectable block', () => {
    open()
    reply()
    const body = screen.getByTestId('agent-detail-body')
    expect(body.tagName).toBe('PRE')
    expect(body.tabIndex).toBe(0)
    expect(body.getAttribute('aria-label')).toBe('System prompt')
  })

  it('moves focus in on open, closes on Escape and gives focus back to the button that opened it', () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    function Host() {
      const [shown, setShown] = useState(true)
      return shown ? <AgentDetailDialog name="reviewer" source="project" onClose={() => setShown(false)} /> : null
    }
    render(<Host />)
    reply()
    const dialog = screen.getByRole('dialog')
    expect(dialog.contains(document.activeElement)).toBe(true)
    act(() => { vi.advanceTimersByTime(20) })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('Copy puts the whole system prompt on the clipboard and says so', async () => {
    mockWriteText.mockResolvedValue(true)
    open()
    reply({ body: 'line one\nline two' })
    vi.useRealTimers()
    fireEvent.click(screen.getByTestId('agent-detail-copy'))
    expect(mockWriteText).toHaveBeenCalledWith('line one\nline two')
    await waitFor(() => expect(screen.getByTestId('agent-detail-copy').textContent).toBe('Copied'))
  })

  it('a failed Copy says so instead of claiming success', async () => {
    mockWriteText.mockResolvedValue(false)
    open()
    reply()
    vi.useRealTimers()
    fireEvent.click(screen.getByTestId('agent-detail-copy'))
    await waitFor(() => expect(screen.getByTestId('agent-detail-copy-failed')).toBeTruthy())
    expect(screen.getByTestId('agent-detail-copy').textContent).toBe('Copy')
  })

  it('Mention does what the row click does, closes the dialog and leaves the focus where the mention puts it', () => {
    const composer = document.createElement('textarea')
    document.body.appendChild(composer)
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const { onMention } = (() => {
      const m = vi.fn((name: string) => { composer.focus(); void name })
      function Host() {
        const [shown, setShown] = useState(true)
        return shown ? <AgentDetailDialog name="reviewer" source="project" onClose={() => setShown(false)} onMention={m} /> : null
      }
      render(<Host />)
      return { onMention: m }
    })()
    reply()
    fireEvent.click(screen.getByTestId('agent-detail-mention'))
    expect(onMention).toHaveBeenCalledWith('reviewer')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(composer)
    composer.remove()
    trigger.remove()
  })

  it('shows a failure with Retry when the agent is gone, and Retry asks again', () => {
    open()
    reply({ error: 'not_found', description: undefined, tools: undefined, model: undefined, body: undefined, truncated: undefined })
    expect(screen.getByTestId('agent-detail-failed').textContent).toContain('no longer in the list')
    const before = sent.filter(m => m.type === 'get_agent_detail').length
    fireEvent.click(screen.getByTestId('agent-detail-retry'))
    expect(sent.filter(m => m.type === 'get_agent_detail').length).toBe(before + 1)
    expect(screen.getByTestId('agent-detail-loading')).toBeTruthy()
  })

  it('an unanswered request ends in an error with Retry, and a late reply replaces the error', () => {
    open()
    act(() => { vi.advanceTimersByTime(AGENT_DETAIL_TIMEOUT_MS + 1) })
    expect(screen.getByTestId('agent-detail-failed').textContent).toContain('Could not load this agent.')
    reply()
    expect(screen.queryByTestId('agent-detail-failed')).toBeNull()
    expect(screen.getByTestId('agent-detail-body').textContent).toBe('You review.')
  })

  it('not connected: its own message, no request and no Retry; the request goes out when the connection returns', () => {
    useConnectionStore.setState({ connectionPhase: 'reconnecting' })
    open()
    expect(sent.filter(m => m.type === 'get_agent_detail')).toHaveLength(0)
    expect(screen.getByTestId('agent-detail-offline').textContent).toBe('Not connected. The details load when the connection returns.')
    expect(screen.queryByTestId('agent-detail-retry')).toBeNull()
    expect(screen.queryByTestId('agent-detail-failed')).toBeNull()
    act(() => { useConnectionStore.setState({ connectionPhase: 'connected' }) })
    expect(sent.filter(m => m.type === 'get_agent_detail')).toHaveLength(1)
    expect(screen.getByTestId('agent-detail-loading')).toBeTruthy()
  })

  it('ignores a reply for another agent, another request or another session', () => {
    open()
    const req = lastRequest()
    reply({ name: 'someone-else' }, req)
    reply({ requestId: 'agent-detail-other' }, req)
    reply({ sessionId: 's2' }, req)
    reply({ source: 'user' }, req)
    expect(screen.getByTestId('agent-detail-loading')).toBeTruthy()
    expect(screen.queryByTestId('agent-detail-body')).toBeNull()
    reply({}, req)
    expect(screen.getByTestId('agent-detail-body')).toBeTruthy()
  })

  it('a reply that lands after the dialog was closed is dropped', () => {
    const { ui } = open()
    const req = lastRequest()
    ui.unmount()
    expect(useConnectionStore.getState().agentDetail).toBeNull()
    reply({}, req)
    expect(useConnectionStore.getState().agentDetail).toBeNull()
  })

  it('opening another agent drops the first agent\'s late reply', () => {
    const first = open({ name: 'first' })
    const firstReq = lastRequest()
    first.ui.unmount()
    open({ name: 'second' })
    reply({}, firstReq)
    expect(screen.getByTestId('agent-detail-loading')).toBeTruthy()
    expect(screen.queryByTestId('agent-detail-body')).toBeNull()
  })

  it('closes when the active session changes', () => {
    const { onClose } = open()
    act(() => { useConnectionStore.setState({ activeSessionId: 's2' }) })
    expect(onClose).toHaveBeenCalled()
  })
})
