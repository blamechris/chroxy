/**
 * #10074 -- a background session's "task finished" notice must survive the real wire
 * order (stream_start, deltas, stream_end, result) and word itself from how the turn
 * ended (shared `turnCompletionNoticeText`, #10061). Real store, real `handleMessage`.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import type { SessionState } from './types'

const ctx = { url: 'wss://t' } as never
const FG = 'fg'
const BG = 'bg'
type Frame = Record<string, unknown>

const send = (f: Frame) => handleMessage({ ...f } as never, ctx)
const notices = () =>
  useConnectionStore.getState().sessionNotifications.filter((n) => n.eventType === 'completed')

// pushSessionNotification dedupes by (session, type), so the list cannot show a double
// raise; count every write of the notification list instead.
let raises = 0
let unsub: (() => void) | null = null

function seed(active = FG): void {
  unsub?.()
  raises = 0
  useConnectionStore.setState({
    activeSessionId: active,
    sessionNotifications: [],
    sessions: [
      { sessionId: FG, name: 'Foreground' },
      { sessionId: BG, name: 'Background' },
    ],
    sessionStates: {
      [FG]: createEmptySessionState() as SessionState,
      [BG]: createEmptySessionState() as SessionState,
    },
  } as never)
  let prev = useConnectionStore.getState().sessionNotifications
  unsub = useConnectionStore.subscribe((st) => {
    if (st.sessionNotifications !== prev) {
      if (st.sessionNotifications.some((n) => n.eventType === 'completed')) raises++
      prev = st.sessionNotifications
    }
  })
}

function turn(sessionId: string, result: Frame = {}, extra: Frame = {}): void {
  send({ type: 'stream_start', sessionId, messageId: 'm1', ...extra })
  send({ type: 'stream_delta', sessionId, messageId: 'm1', delta: 'hi', ...extra })
  send({ type: 'stream_end', sessionId, messageId: 'm1', ...extra })
  send({ type: 'result', sessionId, ...result })
}

afterEach(() => {
  unsub?.()
  unsub = null
  useConnectionStore.setState({ socket: null, sessionStates: {}, sessionNotifications: [], activeSessionId: null } as never)
})

describe('background completion notice (#10074)', () => {
  it('a streamed background turn raises one "Task completed" after stream_end', () => {
    seed()
    turn(BG)
    expect(notices().map((n) => n.message)).toEqual(['Task completed'])
    expect(notices()[0]!.sessionId).toBe(BG)
    expect(raises).toBe(1)
  })

  it('a stopped turn (endedByStop) says stopped', () => {
    seed()
    turn(BG, { endedByStop: true })
    expect(notices().map((n) => n.message)).toEqual(['Task stopped'])
  })

  it('a refused turn says refused', () => {
    seed()
    turn(BG, { turnOutcome: 'refused' })
    expect(notices().map((n) => n.message)).toEqual(['Request refused'])
  })

  it('a truncated turn says cut off', () => {
    seed()
    turn(BG, { turnOutcome: 'truncated' })
    expect(notices().map((n) => n.message)).toEqual(['Response cut off'])
  })

  it('stopped_before_output raises nothing', () => {
    seed()
    turn(BG, { turnOutcome: 'stopped_before_output' })
    expect(notices()).toEqual([])
  })

  it('replayed results (both provenance forms) neither notify nor consume the live mark', () => {
    seed()
    send({ type: 'stream_start', sessionId: BG, messageId: 'm1' })
    send({ type: 'stream_end', sessionId: BG, messageId: 'm1' })
    send({ type: 'result', sessionId: BG, replayed: true })
    send({ type: 'result', sessionId: BG, historySeq: 4 })
    expect(raises).toBe(0)
    send({ type: 'result', sessionId: BG })
    expect(raises).toBe(1)
    expect(notices().map((n) => n.message)).toEqual(['Task completed'])
  })

  it('a live turn interleaved with a history replay of the same session notifies once', () => {
    seed()
    send({ type: 'history_replay_start', sessionId: BG, fullHistory: true, truncated: false, latestSeq: 2 })
    send({ type: 'session_activity', sessionId: BG, isBusy: true })
    turn(BG)
    send({ type: 'history_replay_end', sessionId: BG, latestSeq: 2 })
    expect(raises).toBe(1)
    expect(notices().map((n) => n.message)).toEqual(['Task completed'])
  })

  it('a busy session_list snapshot plus replay plus a live result-only notifies once', () => {
    seed()
    send({
      type: 'session_list',
      sessions: [
        { sessionId: FG, name: 'Foreground', isBusy: false },
        { sessionId: BG, name: 'Background', isBusy: true },
      ],
    })
    send({ type: 'history_replay_start', sessionId: BG, fullHistory: true, truncated: false, latestSeq: 1 })
    send({ type: 'message', sessionId: BG, messageType: 'response', messageId: 'r1', content: 'x', timestamp: 1, historySeq: 1 })
    send({ type: 'result', sessionId: BG, replayed: true })
    send({ type: 'history_replay_end', sessionId: BG, latestSeq: 1 })
    expect(raises).toBe(0)
    send({ type: 'result', sessionId: BG })
    expect(raises).toBe(1)
  })

  it('removing a session via session_list clears its mark', () => {
    seed()
    send({ type: 'session_activity', sessionId: BG, isBusy: true })
    send({ type: 'session_list', sessions: [{ sessionId: FG, name: 'Foreground' }] })
    send({
      type: 'session_list',
      sessions: [{ sessionId: FG, name: 'Foreground' }, { sessionId: BG, name: 'Background' }],
    })
    send({ type: 'result', sessionId: BG })
    expect(raises).toBe(0)
  })

  it('replayed stream frames do not mark a live turn', () => {
    seed()
    turn(BG, { replayed: true }, { replayed: true })
    send({ type: 'result', sessionId: BG })
    expect(notices()).toEqual([])
  })

  it('the foreground session raises nothing', () => {
    seed()
    turn(FG)
    expect(notices()).toEqual([])
  })

  it('two results for one turn raise one notice', () => {
    seed()
    turn(BG)
    send({ type: 'result', sessionId: BG })
    expect(raises).toBe(1)
  })
})
