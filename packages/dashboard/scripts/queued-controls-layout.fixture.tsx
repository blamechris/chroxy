import React from 'react'
import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { ChatView, type ChatViewMessage } from '../src/components/ChatView'

// #10095: the REAL ChatView with the production stylesheet, showing one queued follow-up (Edit and
// Cancel side by side) and one not-sent bubble (Edit alone). Handlers record what a press reached.
const clicks: string[] = []
;(window as unknown as { __clicks: string[] }).__clicks = clicks
const width = Number(new URLSearchParams(window.location.search).get('width')) || 600
const now = Date.now()
const messages: ChatViewMessage[] = [
  { id: 'q1', type: 'user_input', content: 'queued follow-up', timestamp: now },
  { id: 'n1', type: 'user_input', content: 'refused follow-up', timestamp: now, notSent: 'refused' },
]

createRoot(document.getElementById('root')!).render(
  <div style={{ width, height: 600, display: 'flex', flexDirection: 'column' }}>
    <ChatView
      messages={messages}
      isStreaming
      queuedIds={new Set(['q1'])}
      onEditQueued={(id: string) => { clicks.push(`edit:${id}`) }}
      onCancelQueued={(id: string) => { clicks.push(`cancel:${id}`) }}
      onRestoreNotSent={(id: string) => { clicks.push(`restore:${id}`) }}
      queuedEditableIds={new Set(['q1'])}
      restorableNotSentIds={new Set(['n1'])}
    />
  </div>,
)
