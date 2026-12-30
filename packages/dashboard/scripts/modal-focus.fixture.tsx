import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { Modal } from '../src/components/Modal'
import { AgentDetailDialog } from '../src/components/AgentDetailDialog'
import { FolderTrustBanner } from '../src/components/FolderTrustBanner'
import { useConnectionStore } from '../src/store/connection'
import type { FolderTrustEntry } from '../src/store/types'
import { applyTheme } from '../src/theme/theme-engine'
import { BUILT_IN_THEMES } from '../src/theme/themes'

const noop = () => {}
useConnectionStore.setState({
  connectionPhase: 'connected', activeSessionId: 's1',
  requestAgentDetail: () => true, clearAgentDetail: noop,
  agentDetail: {
    status: 'loaded', name: 'reviewer', source: 'project', requestId: 'fixture', sessionId: 's1',
    detail: { description: 'Reviews code', tools: ['Read'],
      body: 'Read the project and review the changes.\n'.repeat(200), truncated: false },
  },
})
const entry: FolderTrustEntry = {
  status: 'untrusted', digest: 'a'.repeat(64), appliesFrom: 'next_turn',
  summary: {
    files: [], hooks: [], statusLine: [], enabledPlugins: [],
    counts: { agents: 0, skills: 0, commands: 0 }, warnings: [],
    hasCommandBearingFiles: true, untrustable: false,
    mcpServers: Array.from({ length: 30 }, (_, i) => ({ file: '/work/project/.mcp.json', name: `server-${i}`, command: 'example-server' })),
  },
}
// Use the real theme roster and application function so the contrast check covers every theme.
Object.assign(window, { __themes: BUILT_IN_THEMES.map(t => t.id), __setTheme: (id: string) => applyTheme(BUILT_IN_THEMES.find(t => t.id === id)!) })

// #9766: one real Modal with a spread of control kinds, and controls behind it,
// for modal-focus.test.mjs to drive with a real keyboard and mouse. Nothing here
// reaches a daemon; every handler only changes local state.
function Page() {
  const [open, setOpen] = useState(false)
  const [agentOpen, setAgentOpen] = useState(false)
  return (
    <div>
      <button id="behind-before" type="button">Behind before</button>
      <button id="opener" type="button" onClick={() => setOpen(true)}>Open dialog</button>
      <button id="behind-after" type="button">Behind after</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Focus test">
        <input id="stop-name" type="text" aria-label="Name" />
        <button id="stop-button" type="button">Plain button</button>
        <label><input id="stop-check" type="checkbox" /> Check</label>
        <select id="stop-select" aria-label="Choice">
          <option>One</option>
          <option>Two</option>
        </select>
        <button id="skipped-disabled" type="button" disabled>Disabled</button>
        <button id="skipped-negative" type="button" tabIndex={-1}>Not in the Tab order</button>
        <div id="stop-region" tabIndex={0} role="region" aria-label="Scrollable text" style={{ maxHeight: 40, overflow: 'auto' }}>
          <p>Line one</p><p>Line two</p><p>Line three</p><p>Line four</p><p>Line five</p>
        </div>
        <button id="stop-close" type="button" onClick={() => setOpen(false)}>Close</button>
      </Modal>
      <button id="agent-opener" type="button" onClick={() => setAgentOpen(true)}>Agent details</button>
      {agentOpen && <AgentDetailDialog name="reviewer" source="project" onClose={() => setAgentOpen(false)} />}
      <FolderTrustBanner entry={entry} onTrust={noop} onUntrust={noop} />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Page />)
