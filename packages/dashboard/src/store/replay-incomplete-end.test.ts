/**
 * #9021 -- a history replay the server could not finish ends with
 * `history_replay_end { incomplete: true }`. The client must LEAVE the replaying
 * state but must not adopt a cursor past the gap, or a later delta reconnect would
 * never refetch the entry that failed. Through the REAL dashboard store.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  getHistoryCursor,
  getHistoryCursors,
  getReplayWindowDepth,
  recordHistorySeq,
  resetReplayReconcile,
} from '@chroxy/store-core'
import { useConnectionStore } from './connection'
import { _testMessageHandler, clearDeltaBuffers, clearPermissionSplits, resetReplayFlags } from './message-handler'
import { createEmptySessionState } from './utils'

const SID = 'sess-incomplete'

function boot() {
  clearDeltaBuffers()
  clearPermissionSplits()
  resetReplayFlags()
  resetReplayReconcile({ clearCursors: true })
  useConnectionStore.setState({
    activeSessionId: SID,
    sessionStates: { [SID]: createEmptySessionState() },
    socket: null,
  })
  _testMessageHandler.setContext({
    url: 'ws://x', token: 't', isReconnect: false, silent: false,
    socket: { send: () => {}, readyState: 1 } as unknown as WebSocket,
  })
  return (m: Record<string, unknown>) => _testMessageHandler.handle({ ...m })
}

describe('incomplete history replay end (#9021) -- dashboard', () => {
  let send: ReturnType<typeof boot>
  beforeEach(() => { send = boot() })

  it('uses the canonical reconnect cursor after a full replay in the tail band (#9924)', () => {
    const latestSeq = 2 ** 52 + 60
    recordHistorySeq(SID, latestSeq)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, latestSeq })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq, resumeCursor: 60 })
    resetReplayReconcile()
    expect(getHistoryCursors()).toEqual({ [SID]: 60 })
  })

  it('ignores a canonical cursor on an incomplete full replay (#9924)', () => {
    recordHistorySeq(SID, 2 ** 52 + 40)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, latestSeq: 2 ** 52 + 60 })
    send({ type: 'history_replay_end', sessionId: SID, incomplete: true, latestSeq: 2 ** 52 + 60, resumeCursor: 60 })
    resetReplayReconcile()
    expect(getHistoryCursors()).toEqual({})
  })

  it('leaves the replaying state and keeps the previous cursor', () => {
    recordHistorySeq(SID, 4)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 9 })
    expect(getReplayWindowDepth(SID)).toBe(1)
    send({ type: 'history_replay_end', sessionId: SID, incomplete: true, failedSeq: 5 })
    expect(getReplayWindowDepth(SID)).toBe(0)
    expect(getHistoryCursor(SID)).toBe(4)
  })

  it('ignores a latestSeq that rides along an incomplete end', () => {
    recordHistorySeq(SID, 4)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 9 })
    send({ type: 'history_replay_end', sessionId: SID, incomplete: true, failedSeq: 5, latestSeq: 9 })
    expect(getHistoryCursor(SID)).toBe(4)
  })

  it('a complete end still advances the cursor', () => {
    recordHistorySeq(SID, 4)
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 9 })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 9 })
    expect(getReplayWindowDepth(SID)).toBe(0)
    expect(getHistoryCursor(SID)).toBe(9)
  })
})
