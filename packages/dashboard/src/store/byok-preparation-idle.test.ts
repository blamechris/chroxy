import { execFileSync } from 'node:child_process'
import { URL as NodeURL, fileURLToPath } from 'node:url'
import { it, expect, vi, afterEach } from 'vitest'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import { inputBarBusyProps } from '../lib/session-busy'

const serverDir = fileURLToPath(new NodeURL('../../../server/', import.meta.url))
const receive = (msg: Record<string, unknown>) => handleMessage(msg, { url: 'wss://test' } as never)
const state = () => useConnectionStore.getState().sessionStates.s1!
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, activeSessionId: null, sessionStates: {} })
})

// D1/D5 use frames generated from real server code on every run. A static idle
// fixture would pass even when the server stopped emitting the required list.
for (const secondSend of [false, true]) {
  it(`watching dashboard becomes idle after BYOK refusal (nonterminal error=${secondSend})`, () => {
    const script = `import { byokPreparationFrames } from './tests/helpers/byok-preparation-frames.js';
      console.log('FRAMES:' + JSON.stringify(await byokPreparationFrames({ secondSend: ${secondSend} })))`
    const output = execFileSync(process.execPath, ['--import', './tests/_setup.mjs', '--input-type=module', '--eval', script],
      { cwd: serverDir, encoding: 'utf8', timeout: 15_000 })
    const capture = JSON.parse(output.split('\n').find(line => line.startsWith('FRAMES:'))!.slice(7)) as {
      frames: Record<string, unknown>[]; pendingFrames: number
    }
    vi.useFakeTimers()
    useConnectionStore.setState({
      socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket,
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'Test', provider: 'claude-byok' }] as never,
      sessionStates: { s1: { ...createEmptySessionState(), isIdle: true } },
    })
    for (const frame of capture.frames.slice(0, capture.pendingFrames)) receive(frame)
    expect(state().isIdle).toBe(false)
    for (const frame of capture.frames.slice(capture.pendingFrames)) receive(frame)
    vi.advanceTimersByTime(30_001)
    expect(state().isIdle).toBe(true)
    expect(inputBarBusyProps(state())).toEqual({ isStreaming: false, isBusy: false })
  })
}
