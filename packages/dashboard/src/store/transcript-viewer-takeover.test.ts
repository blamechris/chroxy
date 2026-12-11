/**
 * #9649 — the read-only viewer's "Take over" action and the coded
 * `CONVERSATION_IN_USE` refusal, driven through the real store and the real
 * `handleMessage` (connection.ts wires message-handler.ts to this same store).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

function createMockSocket() {
  return {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as WebSocket
}

const ID = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb'
const OTHER = 'cccccccc-1111-4222-8333-dddddddddddd'
const ctx = () => ({ url: 'wss://t', token: 'tok', socket: undefined, isReconnect: false, silent: false })

function conv(id: string, extra: Record<string, unknown> = {}) {
  return {
    conversationId: id, project: '/p', projectName: 'p', modifiedAt: '2026-12-01', modifiedAtMs: 1,
    sizeBytes: 1, preview: 'hi', cwd: '/work/p', provider: 'claude', ...extra,
  }
}

function sentPayloads(socket: WebSocket): Array<Record<string, unknown>> {
  return (socket.send as ReturnType<typeof vi.fn>).mock.calls.map(c => JSON.parse(c[0] as string))
}

async function load() {
  const { useConnectionStore } = await import('./connection')
  const { handleMessage } = await import('./message-handler')
  return { store: useConnectionStore, handleMessage }
}

describe('takeOverViewedConversation (#9649)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(async () => {
    const { store } = await load()
    store.getState().closeTranscriptViewer()
    store.setState({ conversationHistory: [], socket: null })
    vi.useRealTimers()
  })

  async function openViewer(extra: Record<string, unknown> = {}, history = [conv(ID)]) {
    const { store, handleMessage } = await load()
    const socket = createMockSocket()
    store.setState({ socket, conversationHistory: history as never, fetchConversationHistory: vi.fn() })
    store.getState().requestConversationTranscript(ID, '/work/p', extra.provider as string | undefined)
    ;(socket.send as ReturnType<typeof vi.fn>).mockClear()
    return { store, handleMessage, socket }
  }

  it('sends resume_conversation with the listed cwd and marks the takeover pending', async () => {
    const { store, socket } = await openViewer()
    store.getState().takeOverViewedConversation()
    expect(sentPayloads(socket)).toEqual([{ type: 'resume_conversation', conversationId: ID, cwd: '/work/p' }])
    expect(store.getState().transcriptViewer.takeoverPending).toBe(true)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBeNull()
  })

  it('names the codex provider for a listed Codex thread', async () => {
    const { store, socket } = await openViewer({}, [conv(ID, { provider: 'codex' })])
    store.getState().takeOverViewedConversation()
    expect(sentPayloads(socket)[0]).toMatchObject({ type: 'resume_conversation', provider: 'codex' })
  })

  it('looks the conversation up case-insensitively and leaves provider off for Claude', async () => {
    const { store, socket } = await openViewer({}, [conv(ID.toUpperCase(), { cwd: '/upper' })])
    store.getState().takeOverViewedConversation()
    const payload = sentPayloads(socket)[0]!
    expect(payload.cwd).toBe('/upper')
    expect('provider' in payload).toBe(false)
  })

  it('a takeover for one of two rows sharing an id uses that row\'s cwd and provider (#7828)', async () => {
    const { store, socket } = await openViewer({ provider: 'codex' }, [
      conv(ID, { provider: 'claude', cwd: '/claude/cwd' }),
      conv(ID, { provider: 'codex', cwd: '/codex/cwd' }),
    ])
    store.getState().takeOverViewedConversation()
    expect(sentPayloads(socket)).toEqual([{ type: 'resume_conversation', conversationId: ID, cwd: '/codex/cwd', provider: 'codex' }])
  })

  it('does not send twice while a takeover is pending', async () => {
    const { store, socket } = await openViewer()
    store.getState().takeOverViewedConversation()
    store.getState().takeOverViewedConversation()
    expect(sentPayloads(socket)).toHaveLength(1)
  })

  it('does nothing when no viewer is open', async () => {
    const { store } = await load()
    const socket = createMockSocket()
    store.setState({ socket })
    store.getState().closeTranscriptViewer()
    store.getState().takeOverViewedConversation()
    expect(socket.send).not.toHaveBeenCalled()
  })

  it('does not stay pending when nothing was sent, and says so', async () => {
    const { store } = await openViewer()
    store.setState({ socket: null })
    store.getState().takeOverViewedConversation()
    expect(store.getState().transcriptViewer.takeoverPending).toBe(false)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('Not connected to server.')
  })

  it('stops waiting after 30 s with a retry hint', async () => {
    const { store } = await openViewer()
    store.getState().takeOverViewedConversation()
    vi.advanceTimersByTime(29_999)
    expect(store.getState().transcriptViewer.takeoverPending).toBe(true)
    vi.advanceTimersByTime(2)
    expect(store.getState().transcriptViewer.takeoverPending).toBe(false)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('No answer from the server. Try again.')
  })

  it('a refusal disarms the timer so it cannot overwrite the refusal later', async () => {
    const { store, handleMessage } = await openViewer()
    const before = vi.getTimerCount()
    store.getState().takeOverViewedConversation()
    expect(vi.getTimerCount()).toBe(before + 1)
    handleMessage({ type: 'session_error', code: 'CONVERSATION_IN_USE', conversationId: ID, inUseBy: 'cli', message: 'Held.' }, ctx() as never)
    expect(vi.getTimerCount()).toBe(before)
    vi.advanceTimersByTime(60_000)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('Held.')
  })

  it('an uncoded session_error while pending ends the takeover with the server text, keeping the toast', async () => {
    const { store, handleMessage } = await openViewer()
    store.setState({ serverErrors: [] })
    store.getState().takeOverViewedConversation()
    const before = vi.getTimerCount()
    handleMessage({ type: 'session_error', message: 'Provider cannot resume.' }, ctx() as never)
    const v = store.getState().transcriptViewer
    expect(v.takeoverPending).toBe(false)
    expect(v.takeoverRefusal).toBe('Provider cannot resume.')
    expect(vi.getTimerCount()).toBe(before - 1)
    vi.advanceTimersByTime(30_000)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('Provider cannot resume.')
    expect(store.getState().serverErrors.length).toBeGreaterThan(0)
    store.setState({ serverErrors: [] })
  })

  it('a coded refusal with no branch of its own (scope_denied) also ends a pending takeover, keeping the toast', async () => {
    const { store, handleMessage } = await openViewer()
    store.setState({ serverErrors: [] })
    store.getState().takeOverViewedConversation()
    const before = vi.getTimerCount()
    handleMessage({ type: 'session_error', code: 'scope_denied', message: 'Not allowed for this client.' }, ctx() as never)
    const v = store.getState().transcriptViewer
    expect(v.takeoverPending).toBe(false)
    expect(v.takeoverRefusal).toBe('Not allowed for this client.')
    expect(vi.getTimerCount()).toBe(before - 1)
    vi.advanceTimersByTime(30_000)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('Not allowed for this client.')
    expect(store.getState().serverErrors.length).toBeGreaterThan(0)
    store.setState({ serverErrors: [] })
  })

  it('the same uncoded error with no takeover pending leaves the viewer slice untouched', async () => {
    const { store, handleMessage } = await openViewer()
    store.setState({ serverErrors: [] })
    const before = store.getState().transcriptViewer
    handleMessage({ type: 'session_error', message: 'Provider cannot resume.' }, ctx() as never)
    expect(store.getState().transcriptViewer).toBe(before)
    expect(store.getState().serverErrors.length).toBeGreaterThan(0)
    store.setState({ serverErrors: [] })
  })

  it('close and a new fetch both disarm the timer', async () => {
    const { store } = await openViewer()
    store.getState().closeTranscriptViewer()
    const before = vi.getTimerCount()
    store.getState().requestConversationTranscript(ID)
    const afterOpen = vi.getTimerCount()
    store.getState().takeOverViewedConversation()
    expect(vi.getTimerCount()).toBe(afterOpen + 1)
    store.getState().closeTranscriptViewer()
    expect(vi.getTimerCount()).toBeLessThanOrEqual(afterOpen)
    expect(before).toBeLessThanOrEqual(afterOpen)
    expect(store.getState().transcriptViewer.takeoverPending).toBe(false)

    store.getState().requestConversationTranscript(ID)
    store.getState().takeOverViewedConversation()
    store.getState().requestConversationTranscript(OTHER)
    const v = store.getState().transcriptViewer
    expect(v.conversationId).toBe(OTHER)
    expect(v.takeoverPending).toBe(false)
    expect(v.takeoverRefusal).toBeNull()
    vi.advanceTimersByTime(60_000)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBeNull()
  })

  it('a CONVERSATION_IN_USE refusal with no viewer open opens one that sends the listed provider (#7828)', async () => {
    const { store, handleMessage } = await load()
    const socket = createMockSocket()
    store.setState({ socket, conversationHistory: [conv(ID, { provider: 'codex' })] as never, fetchConversationHistory: vi.fn() })
    store.getState().closeTranscriptViewer()
    handleMessage({ type: 'session_error', code: 'CONVERSATION_IN_USE', conversationId: ID, inUseBy: 'cli', message: 'Held.' }, ctx() as never)
    const sent = sentPayloads(socket).filter(p => p.type === 'request_conversation_transcript')
    expect(sent).toEqual([{ type: 'request_conversation_transcript', conversationId: ID, cwd: '/work/p', provider: 'codex' }])
  })

  it('the same refusal for a listing row with no provider sends none (#7828)', async () => {
    const { store, handleMessage } = await load()
    const socket = createMockSocket()
    store.setState({ socket, conversationHistory: [conv(ID, { provider: null })] as never, fetchConversationHistory: vi.fn() })
    store.getState().closeTranscriptViewer()
    handleMessage({ type: 'session_error', code: 'CONVERSATION_IN_USE', conversationId: ID, inUseBy: 'cli', message: 'Held.' }, ctx() as never)
    const sent = sentPayloads(socket).filter(p => p.type === 'request_conversation_transcript')
    expect(sent).toHaveLength(1)
    expect('provider' in sent[0]!).toBe(false)
  })

  it('opening another conversation clears an earlier refusal', async () => {
    const { store, handleMessage } = await openViewer()
    handleMessage({ type: 'session_error', code: 'CONVERSATION_IN_USE', conversationId: ID, message: 'Held.' }, ctx() as never)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('Held.')
    store.getState().requestConversationTranscript(OTHER)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBeNull()
  })

  it('session_switched for the viewed conversation closes the viewer (case-insensitive)', async () => {
    const { store, handleMessage } = await openViewer()
    store.getState().takeOverViewedConversation()
    const withTimer = vi.getTimerCount()
    handleMessage({ type: 'session_switched', sessionId: 's-new', name: 'n', cwd: '/work/p', conversationId: ID.toUpperCase() }, ctx() as never)
    expect(store.getState().transcriptViewer.conversationId).toBeNull()
    expect(vi.getTimerCount()).toBe(withTimer - 1)
  })

  it('session_switched for a different conversation id, or with no conversation id, leaves the viewer alone', async () => {
    const { store, handleMessage } = await openViewer()
    store.getState().takeOverViewedConversation()
    handleMessage({ type: 'session_switched', sessionId: 's-1', name: 'n', cwd: '/x', conversationId: OTHER }, ctx() as never)
    handleMessage({ type: 'session_switched', sessionId: 's-2', name: 'n', cwd: '/x' }, ctx() as never)
    expect(store.getState().transcriptViewer.conversationId).toBe(ID)
    expect(store.getState().transcriptViewer.takeoverPending).toBe(true)
  })

  it('a matching session_switched closes the viewer even when the wait already ended with a refusal', async () => {
    const { store, handleMessage } = await openViewer()
    store.getState().takeOverViewedConversation()
    handleMessage({ type: 'session_error', code: 'CONVERSATION_IN_USE', conversationId: ID, message: 'Held.' }, ctx() as never)
    expect(store.getState().transcriptViewer.takeoverPending).toBe(false)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('Held.')
    handleMessage({ type: 'session_switched', sessionId: 's-3', name: 'n', cwd: '/x', conversationId: ID }, ctx() as never)
    expect(store.getState().transcriptViewer.conversationId).toBeNull()
    expect(store.getState().transcriptViewer.takeoverRefusal).toBeNull()
  })

  it('a refusal for another conversation leaves an open viewer (and its pending takeover) alone', async () => {
    const { store, handleMessage, socket } = await openViewer({}, [conv(ID), conv(OTHER)])
    store.setState({ serverErrors: [] })
    store.getState().takeOverViewedConversation()
    ;(socket.send as ReturnType<typeof vi.fn>).mockClear()
    const before = store.getState().transcriptViewer
    handleMessage({ type: 'session_error', code: 'CONVERSATION_IN_USE', conversationId: OTHER, inUseBy: 'cli', message: 'Other is held.' }, ctx() as never)
    expect(store.getState().transcriptViewer).toBe(before)
    expect(before.takeoverPending).toBe(true)
    expect(socket.send).not.toHaveBeenCalled()
    expect(store.getState().serverErrors.length).toBeGreaterThan(0)
    store.setState({ serverErrors: [] })
  })
})

describe('CONVERSATION_IN_USE (#9649)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(async () => {
    const { store } = await load()
    store.getState().closeTranscriptViewer()
    store.setState({ conversationHistory: [], socket: null, serverErrors: [] })
    vi.useRealTimers()
  })

  const refusal = (extra: Record<string, unknown> = {}) => ({
    type: 'session_error', code: 'CONVERSATION_IN_USE', conversationId: ID, message: 'Open in the Claude desktop app.', ...extra,
  })

  async function setup(history = [conv(ID)]) {
    const { store, handleMessage } = await load()
    const socket = createMockSocket()
    const fetchHistory = vi.fn()
    store.getState().closeTranscriptViewer()
    store.setState({ socket, conversationHistory: history as never, fetchConversationHistory: fetchHistory, serverErrors: [] })
    return { store, handleMessage, socket, fetchHistory }
  }

  it('viewer open on that conversation: stores the server text, refreshes the list, raises nothing', async () => {
    const { store, handleMessage, fetchHistory } = await setup()
    store.getState().requestConversationTranscript(ID)
    store.getState().takeOverViewedConversation()
    handleMessage(refusal({ inUseBy: 'claude-desktop', conversationId: ID.toUpperCase() }), ctx() as never)
    const v = store.getState().transcriptViewer
    expect(v.conversationId).toBe(ID)
    expect(v.takeoverPending).toBe(false)
    expect(v.takeoverRefusal).toBe('Open in the Claude desktop app.')
    expect(fetchHistory).toHaveBeenCalledTimes(1)
    expect(store.getState().serverErrors).toHaveLength(0)
  })

  it('viewer open on that conversation and held by chroxy: still the viewer, no toast', async () => {
    const { store, handleMessage } = await setup()
    store.getState().requestConversationTranscript(ID)
    handleMessage(refusal({ inUseBy: 'chroxy', message: 'In another session.' }), ctx() as never)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('In another session.')
    expect(store.getState().serverErrors).toHaveLength(0)
  })

  it('no viewer, another app: opens the viewer on it with the refusal, no toast', async () => {
    const { store, handleMessage, socket, fetchHistory } = await setup([conv(ID, { provider: 'codex' })])
    handleMessage(refusal({ inUseBy: 'cli' }), ctx() as never)
    const v = store.getState().transcriptViewer
    expect(v.conversationId).toBe(ID)
    expect(v.takeoverRefusal).toBe('Open in the Claude desktop app.')
    expect(v.status).toBe('loading')
    expect(sentPayloads(socket)).toEqual([
      { type: 'request_conversation_transcript', conversationId: ID, cwd: '/work/p', provider: 'codex' },
    ])
    expect(fetchHistory).toHaveBeenCalledTimes(1)
    expect(store.getState().serverErrors).toHaveLength(0)
  })

  it('no viewer, cannot-tell case without inUseBy, conversation not listed: still opens the viewer', async () => {
    const { store, handleMessage, socket } = await setup([])
    handleMessage(refusal({ message: 'Cannot tell whether it is open.' }), ctx() as never)
    expect(store.getState().transcriptViewer.conversationId).toBe(ID)
    expect(store.getState().transcriptViewer.takeoverRefusal).toBe('Cannot tell whether it is open.')
    expect(sentPayloads(socket)).toEqual([{ type: 'request_conversation_transcript', conversationId: ID }])
    expect(store.getState().serverErrors).toHaveLength(0)
  })

  it('no viewer, held by chroxy: falls through to the generic handling (toast)', async () => {
    const { store, handleMessage, fetchHistory } = await setup()
    handleMessage(refusal({ inUseBy: 'chroxy', message: 'Open in another Chroxy session.' }), ctx() as never)
    expect(store.getState().transcriptViewer.conversationId).toBeNull()
    expect(fetchHistory).not.toHaveBeenCalled()
    expect(store.getState().serverErrors.length).toBeGreaterThan(0)
  })

  it('is keyed on the code, not the text: the same text with another code opens nothing', async () => {
    const { store, handleMessage } = await setup()
    handleMessage(refusal({ code: 'SOMETHING_ELSE' }), ctx() as never)
    expect(store.getState().transcriptViewer.conversationId).toBeNull()
  })
})
