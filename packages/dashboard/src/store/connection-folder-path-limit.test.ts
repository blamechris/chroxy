/**
 * #9797 — the REAL store actions send no directory lookup, git check or preset
 * request for a path longer than the daemon accepts (the daemon would refuse each
 * and the dashboard would toast it while the person is still typing).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { FOLDER_PATH_MAX_LENGTH } from '@chroxy/protocol'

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

beforeEach(() => {
  vi.resetModules()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

async function load() {
  const { useConnectionStore } = await import('./connection')
  const registry = await import('./directory-listing-requests')
  registry.clearDirectoryListingRequests()
  const { socket, sent } = fakeSocket()
  useConnectionStore.setState({ socket, serverCapabilities: { directoryListingRequestIdV1: true } })
  return { store: useConnectionStore.getState(), sent, registry }
}

const pathAt = (n: number) => '/' + 'p'.repeat(n - 1)
const atLimit = pathAt(FOLDER_PATH_MAX_LENGTH)
const overLimit = pathAt(FOLDER_PATH_MAX_LENGTH + 1)

describe('folder path limit in the store (#9797)', () => {
  it('requestDirectoryListing: sends at the limit, nothing over it', async () => {
    const { store, sent } = await load()
    store.requestDirectoryListing(atLimit)
    expect(sent).toHaveLength(1)
    store.requestDirectoryListing(overLimit)
    expect(sent).toHaveLength(1)
  })

  it('requestDirectoryListingFor: sends and registers at the limit, neither over it', async () => {
    const { store, sent, registry } = await load()
    store.requestDirectoryListingFor(atLimit, 'r1', vi.fn())
    expect(sent).toHaveLength(1)
    expect(registry.pendingDirectoryListingRequestCount()).toBe(1)
    const onNotSent = vi.fn()
    store.requestDirectoryListingFor(overLimit, 'r2', vi.fn(), onNotSent)
    expect(onNotSent).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)
    expect(registry.pendingDirectoryListingRequestCount()).toBe(1)
  })

  it('requestGitRepoCheck: sends at the limit, nothing over it', async () => {
    const { store, sent } = await load()
    store.requestGitRepoCheck(atLimit, 'g1')
    expect(sent).toHaveLength(1)
    store.requestGitRepoCheck(overLimit, 'g2')
    expect(sent).toHaveLength(1)
  })

  it('requestSessionPreset: sends at the limit, nothing over it', async () => {
    const { store, sent } = await load()
    expect(store.requestSessionPreset(atLimit)).toBe(true)
    expect(store.requestSessionPreset(overLimit)).toBe(false)
    expect(sent).toHaveLength(1)
  })
})
