/**
 * #9546 — the REAL `resumeConversation` store action (the component tests mock
 * it): what goes on the wire for a Claude row and for a Codex row.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('./crypto', () => ({
  createKeyPair: vi.fn(() => ({ publicKey: 'mock-pub', secretKey: 'mock-sec' })),
  deriveSharedKey: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  generateConnectionSalt: vi.fn(() => 'mock-salt'),
  deriveConnectionKey: vi.fn(() => new Uint8Array(32)),
  DIRECTION_CLIENT: 0,
  DIRECTION_SERVER: 1,
}))

function fakeSocket() {
  const sent: Array<Record<string, unknown>> = []
  const socket = {
    send: vi.fn((raw: string) => { sent.push(JSON.parse(raw)) }),
    close: vi.fn(),
    readyState: WebSocket.OPEN,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as WebSocket
  return { socket, sent }
}

beforeEach(() => { vi.resetModules() })
afterEach(() => { vi.restoreAllMocks() })

describe('resumeConversation wire frame (#9546)', () => {
  it('a Claude row (provider null) sends cwd and NO provider key', async () => {
    const { useConnectionStore } = await import('./connection')
    const { socket, sent } = fakeSocket()
    useConnectionStore.setState({ socket })
    useConnectionStore.getState().resumeConversation('conv-1', '/work/repo', null)
    expect(sent).toEqual([{ type: 'resume_conversation', conversationId: 'conv-1', cwd: '/work/repo' }])
    expect('provider' in sent[0]!).toBe(false)
  })

  it('a Codex row sends cwd and provider codex', async () => {
    const { useConnectionStore } = await import('./connection')
    const { socket, sent } = fakeSocket()
    useConnectionStore.setState({ socket })
    useConnectionStore.getState().resumeConversation('conv-2', '/work/repo', 'codex')
    expect(sent).toEqual([{ type: 'resume_conversation', conversationId: 'conv-2', cwd: '/work/repo', provider: 'codex' }])
  })
})
