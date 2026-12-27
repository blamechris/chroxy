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

function seed(active = FG): void {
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
}

function turn(sessionId: string, result: Frame = {}, extra: Frame = {}): void {
  send({ type: 'stream_start', sessionId, messageId: 'm1', ...extra })
  send({ type: 'stream_delta', sessionId, messageId: 'm1', delta: 'hi', ...extra })
  send({ type: 'stream_end', sessionId, messageId: 'm1', ...extra })
  send({ type: 'result', sessionId, ...result })
}

afterEach(() => {
  useConnectionStore.setState({ socket: null, sessionStates: {}, sessionNotifications: [], activeSessionId: null } as never)
})

describe('background completion notice (#10074)', () => {
  it('a streamed background turn raises one "Task completed" after stream_end', () => {
    seed()
    turn(BG)
    expect(notices().map((n) => n.message)).toEqual(['Task completed'])
    expect(notices()[0]!.sessionId).toBe(BG)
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

  it('a replayed result raises nothing, even after a live turn marker would exist', () => {
    seed()
    send({ type: 'result', sessionId: BG, replayed: true })
    send({ type: 'result', sessionId: BG, historySeq: 4 })
    expect(notices()).toEqual([])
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
    useConnectionStore.setState({ sessionNotifications: [] } as never)
    send({ type: 'result', sessionId: BG })
    expect(notices()).toEqual([])
  })
})
