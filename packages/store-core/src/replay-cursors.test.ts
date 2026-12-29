import { afterEach, describe, expect, it } from 'vitest'
import {
  dropReplaySessionState, getHistoryCursors, reconcileReplayEnd,
  reconcileReplayStart, recordHistorySeq, resetReplayReconcile,
} from './replay-reconcile'
import { handleHistoryReplayEnd } from './handlers/conversation'

const BAND = 2 ** 52
afterEach(() => resetReplayReconcile({ clearCursors: true }))

function end(latestSeq: number, resumeCursor?: number, incomplete = false) {
  const parsed = handleHistoryReplayEnd({ latestSeq, resumeCursor, incomplete })
  reconcileReplayEnd('s', [], parsed.cursorSeq, {}, parsed.resumeCursor)
}

describe('reconnect cursors (#9924)', () => {
  it('keeps normal delta cursors and advances an empty replay at end', () => {
    recordHistorySeq('s', 10)
    reconcileReplayStart('s', false, [], 12)
    expect(getHistoryCursors()).toEqual({ s: 10 })
    end(12, 12)
    resetReplayReconcile()
    expect(getHistoryCursors()).toEqual({ s: 12 })
  })

  it('a tail still requests full history, then a completed full replay returns to deltas', () => {
    reconcileReplayStart('s', true, [], BAND + 60)
    recordHistorySeq('s', BAND + 60)
    end(BAND + 60)
    expect(getHistoryCursors()).toEqual({ s: BAND + 60 })
    reconcileReplayStart('s', true, [], BAND + 63)
    recordHistorySeq('s', BAND + 63)
    end(BAND + 63, 63)
    resetReplayReconcile()
    expect(getHistoryCursors()).toEqual({ s: 63 })
  })

  it('renegotiates a lower sequence band only after the full replay completes', () => {
    recordHistorySeq('s', BAND + 60)
    reconcileReplayStart('s', true, [], 63)
    recordHistorySeq('s', 20)
    expect(getHistoryCursors()).toEqual({})
    end(63, 63)
    expect(getHistoryCursors()).toEqual({ s: 63 })
    reconcileReplayStart('s', false, [], 64)
    end(64, 64)
    expect(getHistoryCursors()).toEqual({ s: 64 })
  })

  it('a restart or interrupted full rebuild omits the stale cursor across reconnect', () => {
    recordHistorySeq('s', 500)
    reconcileReplayStart('s', true, [], 20)
    recordHistorySeq('s', 5)
    resetReplayReconcile()
    expect(getHistoryCursors()).toEqual({})
  })

  it('an incomplete end cannot certify history even if it carries a cursor', () => {
    recordHistorySeq('s', BAND + 60)
    reconcileReplayStart('s', true, [], BAND + 63)
    end(BAND + 63, 63, true)
    resetReplayReconcile()
    expect(getHistoryCursors()).toEqual({})
  })

  it('does not certify a nested replay until the outer window closes', () => {
    reconcileReplayStart('s', true, [], BAND + 60)
    reconcileReplayStart('s', true, [], BAND + 63)
    recordHistorySeq('s', BAND + 60)
    end(BAND + 60)
    expect(getHistoryCursors()).toEqual({})
    end(BAND + 63, 63)
    expect(getHistoryCursors()).toEqual({ s: 63 })
  })

  it('unknown and removed sessions have no reconnect cursor', () => {
    expect(getHistoryCursors()).toEqual({})
    // An end without a matching start cannot certify a session.
    end(BAND + 60, 60)
    expect(getHistoryCursors().s).not.toBe(60)
    dropReplaySessionState('s')
    expect(getHistoryCursors()).toEqual({})
  })

  it('rejects malformed authoritative cursors', () => {
    for (const resumeCursor of [-1, 1.5, Infinity, '63', null]) {
      expect(handleHistoryReplayEnd({ latestSeq: 63, resumeCursor }).resumeCursor).toBeUndefined()
    }
  })

  it('refreshes recency when a lower-band cursor is renegotiated', () => {
    recordHistorySeq('s', BAND + 60)
    for (let i = 0; i < 63; i++) recordHistorySeq(`other-${i}`, 1)
    reconcileReplayStart('s', true, [], 63)
    end(63, 63)
    recordHistorySeq('new-session', 1)
    expect(Object.keys(getHistoryCursors())).toHaveLength(64)
    expect(getHistoryCursors().s).toBe(63)
    expect(getHistoryCursors()['other-0']).toBeUndefined()
    resetReplayReconcile({ clearCursors: true })
    expect(getHistoryCursors()).toEqual({})
  })
})
