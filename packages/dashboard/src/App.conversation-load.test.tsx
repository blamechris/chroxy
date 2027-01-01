import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { App } from './App'
import { useConnectionStore } from './store/connection'
import { getConnectionContext, handleMessage } from './store/message-handler'

vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ isRecording: false, transcript: '', error: null, isAvailable: false, engine: 'none', start: vi.fn(), stop: vi.fn() }),
}))
vi.mock('./components/MultiTerminalView', () => ({ MultiTerminalView: () => null }))

const initial = useConnectionStore.getState()
const session = { sessionId: 's1', name: 'Notebook', cwd: '/sample', isBusy: false }
const conversations = ['First sketch', 'Second sketch'].map((preview, index) => ({
  conversationId: `sketch-${index}`, preview, cwd: '/sample', projectName: 'Sample',
  modifiedAt: '2026-01-01', modifiedAtMs: index + 1, sizeBytes: 1,
}))

// Keep the real App effects, dashboard store, frame handler and outgoing action.
// Separate renders model the connection becoming usable before the roster arrives.
async function connect() {
  const sent: string[] = []
  vi.stubGlobal('WebSocket', class {
    static OPEN = 1
    readyState = 1
    send(raw: string) { sent.push(JSON.parse(raw).type) }
    close() { this.readyState = 3 }
    addEventListener = vi.fn()
    removeEventListener = vi.fn()
  })
  await act(async () => {
    useConnectionStore.getState().connect('ws://example.invalid/ws', '')
    await vi.advanceTimersByTimeAsync(0)
  })
  // Install the in-memory socket as connected without performing a handshake.
  const ctx = getConnectionContext()!
  act(() => useConnectionStore.setState({ connectionPhase: 'connected', socket: ctx.socket }))
  return {
    lists: () => sent.filter(type => type === 'list_conversations').length,
    roster: (sessions: typeof session[]) => act(() => handleMessage({ type: 'session_list', sessions }, ctx)),
    reply: () => act(() => handleMessage({ type: 'conversations_list', conversations }, ctx)),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok' }) })))
})

afterEach(() => {
  cleanup()
  useConnectionStore.getState().disconnect()
  useConnectionStore.setState(initial, true)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('loads once across Welcome and the first sidebar roster, keeping every conversation (#10356)', async () => {
  render(<App />)
  const client = await connect()
  expect(client.lists()).toBe(1)
  client.roster([session])
  expect(client.lists()).toBe(1)
  client.reply()
  expect(useConnectionStore.getState().conversationHistory).toEqual(conversations)
  for (const row of conversations) {
    expect(screen.getByTestId(`resumable-item-${row.conversationId}`)).toHaveTextContent(row.preview)
  }
})

it('uses a fast reply for the first roster and refreshes on later creates and closes', async () => {
  render(<App />)
  const client = await connect()
  client.reply()
  client.roster([session])
  client.roster([session])
  expect(client.lists()).toBe(1)
  client.roster([])
  expect(client.lists()).toBe(2)
  client.roster([session])
  expect(client.lists()).toBe(3)
})

it('counts an empty first roster and loads once on a replacement connection with a changed roster', async () => {
  render(<App />)
  const first = await connect()
  first.roster([])
  expect(first.lists()).toBe(1)
  first.roster([session])
  expect(first.lists()).toBe(2)
  const next = await connect()
  expect(next.lists()).toBe(1)
  next.roster([])
  expect(next.lists()).toBe(1)
  next.reply()
  expect(useConnectionStore.getState().conversationHistory).toEqual(conversations)
})

it('still permits a fresh read after a timeout without an initial roster', async () => {
  render(<App />)
  const client = await connect()
  expect(client.lists()).toBe(1)
  act(() => { vi.advanceTimersByTime(10_000) })
  expect(useConnectionStore.getState().conversationHistoryLoading).toBe(false)
  act(() => useConnectionStore.getState().fetchConversationHistory())
  expect(client.lists()).toBe(2)
  client.reply()
  expect(useConnectionStore.getState().conversationHistoryLoading).toBe(false)
  expect(useConnectionStore.getState().conversationHistory).toEqual(conversations)
})
