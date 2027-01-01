import React from 'react'
import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { FailedRestoresSection } from '../src/components/FailedRestoresSection'
import { useConnectionStore } from '../src/store/connection'
import { handleMessage } from '../src/store/message-handler'

const source = 'a'.repeat(32)
const state = useConnectionStore
const context = { url: 'ws://fixture', token: '', socket: null, isReconnect: false, silent: false }
state.setState({
  connectionPhase: 'connected',
  socket: { readyState: WebSocket.OPEN, send: (data: string) => {
    const request = JSON.parse(data)
    if (request.type !== 'failed_restore_new_thread') return
    document.body.dataset.transcript = String(request.includeTranscript)
    setTimeout(() => handleMessage({
      type: 'failed_restore_new_thread_result', requestId: request.requestId,
      sourceSessionId: source, ok: request.includeTranscript, sessionId: request.includeTranscript ? 'successor' : undefined,
      message: request.includeTranscript ? undefined : 'The directory this session ran in no longer exists.',
    }, context), 100)
  } } as unknown as WebSocket,
  switchSession: (id) => { document.body.dataset.switched = id },
  serverCapabilities: new URLSearchParams(location.search).has('legacy') ? {} : { failedRestoreActions: true, failedRestoreActionRequestIdV1: true, failedRestoreNewThreadV1: true },
  failedRestores: { type: 'failed_restores_list', generatedAt: new Date().toISOString(), restores: [{
    sessionId: source, failureId: 'fixture-generation', name: 'Earlier Codex work', provider: 'codex', cwd: '/projects/example',
    errorCode: 'CODEX_NATIVE_LOCATOR_MISSING', errorMessage: 'No native resume locator.', historyLength: 2, needsAttention: true,
    worktreeBacked: new URLSearchParams(location.search).has('worktree'),
  }] },
})
createRoot(document.getElementById('root')!).render(<FailedRestoresSection />)
