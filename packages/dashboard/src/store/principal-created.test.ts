import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import { useConnectionStore } from './connection'
import { handleMessage, stopHeartbeat, resetReplayFlags, clearDeltaBuffers, clearPermissionSplits } from './message-handler'

const event = { type: 'principal_created', label: 'codex', scope: 'observe', cwdCount: 1, sessionCount: 0, expiresAt: 1_800_000_000_000 }
const ctx = { url: 'ws://fixture', token: 'fixture', socket: null, isReconnect: false, silent: false }
beforeEach(() => {
  clearDeltaBuffers(); clearPermissionSplits(); resetReplayFlags()
  useConnectionStore.setState({ infoNotifications: [], sessionStates: {}, messages: [], activeSessionId: null })
})
afterEach(() => stopHeartbeat())

describe('principal_created dashboard notice', () => {
  it('passes one event through the real handler into the existing info toast', () => {
    handleMessage({ ...event, futureField: true } as never, ctx as never)
    expect(useConnectionStore.getState().infoNotifications.map(n => n.message)).toEqual([
      `New agent sign-in: codex, Watch, 1 folder, until ${new Date(event.expiresAt).toLocaleString()}`,
    ])
    expect(useConnectionStore.getState().messages).toEqual([])
  })
})
