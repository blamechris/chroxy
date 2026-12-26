/**
 * #9892 -- a reconnect while a reply is streaming must render every chunk once.
 *
 * Driven end to end: the REAL daemon pieces (SessionManager history, EventNormalizer's
 * delta window, the forwarding, WsBroadcaster, replayHistory) write the frames a
 * reconnecting socket receives, in the order they are written, and each frame goes
 * straight into the dashboard's REAL `handleMessage`. Nothing models the client.
 *
 * The interleavings are scripted, not timed: `window()` closes the normalizer's
 * batch window by hand, so "a chunk is in history but not yet on the wire" is held
 * open for exactly as long as a case needs. Client timers (the deferred delta flush)
 * are faked and only advanced where a case says so.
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
vi.mock('./persistence', () => ({ clearPersistedSession: vi.fn() }))

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
// The daemon's own modules, untyped JS: this is the one test that wants the real wire.
// @ts-expect-error no declarations
import { SessionManager } from '../../../server/src/session-manager.js'
// @ts-expect-error no declarations
import { EventNormalizer } from '../../../server/src/event-normalizer.js'
// @ts-expect-error no declarations
import { setupForwarding } from '../../../server/src/ws-forwarding.js'
// @ts-expect-error no declarations
import { WsBroadcaster } from '../../../server/src/ws-broadcaster.js'
// @ts-expect-error no declarations
import { replayHistory, CAPABILITY_HISTORY_INFLIGHT_REPLY } from '../../../server/src/ws-history.js'

import {
  handleMessage, setStore, setConnectionContext, clearDeltaBuffers, clearPermissionSplits, stopHeartbeat, resetReplayFlags,
} from './message-handler'
import { resetReplayReconcile } from '@chroxy/store-core'
import { createEmptySessionState } from './utils'
import type { ConnectionState, ChatMessage } from './types'

const SID = 's1'
type Frame = Record<string, unknown>
const chunk = (n: number) => `CHUNK-${String(n).padStart(2, '0')}\n`

function createMockStore(initial: Partial<ConnectionState>) {
  let state = initial as ConnectionState
  return {
    getState: () => state,
    setState: (s: Partial<ConnectionState> | ((prev: ConnectionState) => Partial<ConnectionState>)) => {
      const patch = typeof s === 'function' ? s(state) : s
      state = { ...state, ...patch }
    },
  }
}

const turns = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

describe('a reconnect while a reply streams, daemon frames through the real client (#9892)', () => {
  let tmp: string
  let store: ReturnType<typeof createMockStore>
  let mgr: any
  let session: EventEmitter
  let normalizer: any
  let broadcaster: any
  /** Frames each socket was written, in order. */
  let wires: Record<string, Frame[]>
  const sockets: Record<string, any> = {}
  const records: Record<string, any> = {}
  /** Which socket feeds the dashboard under test. */
  const CLIENT = 'A'

  const ctx = () => ({
    url: 'wss://t', token: 'tok',
    socket: { send: vi.fn(), close: vi.fn(), readyState: 1 } as unknown as WebSocket,
    isReconnect: false, silent: false,
  })
  const feed = (frame: Frame) => handleMessage(frame as never, ctx() as never)
  const msgs = (): ChatMessage[] => store.getState().sessionStates[SID]!.messages
  const reply = () => msgs().filter((m) => m.type === 'response').map((m) => m.content).join('')
  const all = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => chunk(from + i)).join('')

  function addSocket(name: string, active = true) {
    wires[name] = []
    sockets[name] = { readyState: 1, bufferedAmount: 0, send() {}, close() {} }
    records[name] = {
      id: name, authenticated: true, activeSessionId: SID, subscribedSessionIds: new Set([SID]),
      clientCapabilities: new Set([CAPABILITY_HISTORY_INFLIGHT_REPLY]), _ws: sockets[name],
    }
    if (!active) sockets[name].readyState = 3
  }
  const write = (name: string, frame: Frame) => {
    wires[name]!.push(frame)
    if (name === CLIENT) feed(frame)
  }

  /** The normalizer's batch window closing. */
  const window = () => normalizer._flushDeltas()
  const emit = (n: number) => session.emit('stream_delta', { messageId: 'm1', delta: chunk(n) })
  async function reconnect(opts: Record<string, unknown>) {
    // A reconnect is a NEW socket with a fresh client record.
    const old = sockets[CLIENT]; if (old) old.readyState = 3
    addSocket(CLIENT)
    const ws = sockets[CLIENT]
    const clients = new Map<any, any>([[ws, records[CLIENT]]])
    for (const n of Object.keys(sockets)) if (n !== CLIENT) clients.set(sockets[n], records[n])
    broadcasterClients.clear(); for (const [k, v] of clients) broadcasterClients.set(k, v)
    replayHistory({
      sessionManager: mgr, clients: broadcasterClients,
      send: (w: any, payload: Frame) => { const n = Object.keys(sockets).find((k) => sockets[k] === w)!; write(n, payload) },
      bufferedDeltaLength: (sid: string, mid: string) => normalizer.bufferedDeltaLength(sid, mid),
      permissions: null,
    }, ws, SID, opts)
    await turns()
  }
  const broadcasterClients = new Map<any, any>()

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    localStorage.clear()
    clearDeltaBuffers(); clearPermissionSplits(); resetReplayFlags(); resetReplayReconcile({ clearCursors: true })
    store = createMockStore({
      connectionPhase: 'connected', socket: null,
      sessions: [{ sessionId: SID, name: 'A', provider: 'byok' }], activeSessionId: SID,
      sessionStates: { [SID]: { ...createEmptySessionState(), isIdle: false, streamingMessageId: null, messages: [] } },
      messages: [], terminalBuffer: '', terminalRawBuffer: '', customAgents: [], slashCommands: [],
      connectedClients: [], serverErrors: [], addServerError: () => undefined, appendTerminalData: () => undefined,
      serverProtocolVersion: null,
    } as unknown as Partial<ConnectionState>)
    setStore(store as never)
    setConnectionContext(ctx() as never)

    tmp = mkdtempSync(join(tmpdir(), 'replay-live-overlap-'))
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: join(tmp, 'state.json') })
    session = Object.assign(new EventEmitter(), { destroy() {} })
    mgr._sessions.set(SID, { session, name: 'Work', cwd: '/tmp', createdAt: Date.now() })
    mgr._wireSessionEvents(SID, session)
    // A window that only closes when the test closes it.
    normalizer = new EventNormalizer({ flushIntervalMs: 60_000 })
    wires = {}
    for (const k of Object.keys(sockets)) delete sockets[k]
    addSocket('A'); addSocket('B')
    broadcasterClients.clear()
    broadcasterClients.set(sockets.A, records.A); broadcasterClients.set(sockets.B, records.B)
    broadcaster = new WsBroadcaster({
      clients: broadcasterClients,
      sendFn: (w: any, frame: Frame) => { const n = Object.keys(sockets).find((k) => sockets[k] === w)!; write(n, frame) },
    })
    setupForwarding({
      normalizer, sessionManager: mgr, devPreview: Object.assign(new EventEmitter(), { closeSession() {} }),
      broadcast: (m: Frame) => broadcaster.broadcast(m),
      broadcastToSession: (sid: string, m: Frame, f?: unknown) => broadcaster._broadcastToSession(sid, m, f),
    })
    mgr._recordHistory(SID, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
    session.emit('stream_start', { messageId: 'm1' })
  })
  afterEach(() => {
    normalizer.destroy(); mgr.destroyAll(); rmSync(tmp, { recursive: true, force: true })
    stopHeartbeat(); clearDeltaBuffers(); resetReplayFlags(); resetReplayReconcile({ clearCursors: true })
    setConnectionContext(null); vi.useRealTimers()
  })

  /** Chunks 1-2 reach the dashboard live before the drop. */
  function liveBeforeDrop() {
    emit(1); window()
    emit(2); window()
    vi.advanceTimersByTime(500)
    expect(reply()).toBe(all(1, 2))
  }
  const finish = async (from: number, to = 10) => {
    for (let n = from; n <= to; n++) { emit(n); window() }
    session.emit('stream_end', { messageId: 'm1' })
    vi.advanceTimersByTime(1000)
    await turns()
  }

  it('(a) full replay with a chunk still in the delta window: every chunk once, in order', async () => {
    liveBeforeDrop()
    emit(3) // in history, not on the wire
    await reconnect({ forceFull: true })
    window()
    await finish(4)
    expect(reply()).toBe(all(1, 10))
  })

  it('(b) incremental replay with a chunk still in the delta window', async () => {
    liveBeforeDrop()
    const cursor = mgr.getLatestHistorySeq(SID)
    emit(3)
    await reconnect({ historyCursors: { [SID]: cursor } })
    window()
    await finish(4)
    expect(reply()).toBe(all(1, 10))
  })

  it('(c) a chunk missed while disconnected, a newer one in the window, incremental replay', async () => {
    liveBeforeDrop()
    const cursor = mgr.getLatestHistorySeq(SID)
    sockets[CLIENT].readyState = 3 // the connection is down
    emit(3); window() // chunk 3 goes out to nobody
    emit(4) // chunk 4 is in history, in the window when the client returns
    await reconnect({ historyCursors: { [SID]: cursor } })
    window()
    await finish(5)
    expect(reply()).toBe(all(1, 10))
  })

  it('(d) the client still holds a deferred live delta when the replay starts', async () => {
    emit(1); window(); vi.advanceTimersByTime(500)
    emit(2); window() // delivered, not yet applied: the client flushes it 16-100 ms later
    expect(reply()).toBe(all(1, 1))
    emit(3)
    await reconnect({ forceFull: true })
    window()
    await finish(4)
    expect(reply()).toBe(all(1, 10))
  })

  it('(e) a second, connected client gets exactly the frames it always did', async () => {
    liveBeforeDrop()
    emit(3)
    await reconnect({ forceFull: true })
    window()
    await finish(4)
    expect(wires.B!.filter((f) => f.type === 'stream_delta').map((f) => f.delta).join('')).toBe(all(1, 10))
    // chunk 3 went to B as the frame of its own, not trimmed or merged away
    expect(wires.B!.some((f) => f.type === 'stream_delta' && f.delta === chunk(3))).toBe(true)
  })
})
