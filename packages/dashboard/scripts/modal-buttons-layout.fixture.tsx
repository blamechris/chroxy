import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { CreateSessionModal } from '../src/components/CreateSessionModal'
import { ConfirmDialog } from '../src/components/ConfirmDialog'
import { DirectoryBrowser } from '../src/components/DirectoryBrowser'
import { Modal } from '../src/components/Modal'
import { useConnectionStore } from '../src/store/connection'

// #8779: mount the REAL modal footers with the production stylesheet, one case
// per page load (`?case=<name>`, chosen by modal-buttons-layout.test.mjs, so the
// roster lives in the test). modal-buttons-layout.test.mjs measures the footer
// buttons in a real browser; jsdom lays nothing out.
//
// Nothing here can reach a daemon or take an action. Every handler is a no-op,
// and the store's request and callback functions that CreateSessionModal reads
// are replaced with no-ops before it mounts. The store is never connected. The
// test also blocks, and fails on, any request leaving the Vite origin and any WebSocket.
const noop = () => {}
useConnectionStore.setState({
  requestDirectoryListing: noop,
  requestDirectoryListingFor: () => noop,
  requestGitRepoCheck: noop,
  requestSessionPreset: noop,
  setDirectoryListingCallback: noop,
  setGitRepoCheckCallback: noop,
  dismissSessionDefaultsNotice: noop,
} as never)

const CASE = new URLSearchParams(window.location.search).get('case') ?? ''

// #8611: a provider list shaped as the daemon sends it — a Codex entry with two
// connections (the operator's label already says "subscription"; a second whose
// login and billing are the same word) and the sandbox its Default resolves to.
const NOW = '2026-12-10T00:00:00.000Z'
const connection = (id: string, label: string, requested: 'native' | 'api', route: 'subscription' | 'api') => ({
  version: 1 as const,
  id,
  label,
  provider: 'openai',
  runtime: { id: 'codex', version: null },
  accountRef: null,
  authentication: { requested, observed: 'unknown' as const },
  entitlement: { route, status: 'unknown' as const },
  model: { requested: null, resolved: null },
  execution: { host: 'daemon' as const, inference: 'remote' as const },
  readiness: { state: 'unknown' as const, reasonCode: null, message: 'Verified when the session starts.', recoveryAction: null },
  provenance: { source: 'configured' as const, observedAt: NOW, expiresAt: null },
})
if (CASE === 'new-session-codex-connections') {
  useConnectionStore.setState({
    defaultProvider: 'codex',
    availableProviders: [{
      name: 'codex',
      capabilities: {},
      auth: { ready: true, source: 'oauth', envVar: null, envVars: [], hint: '', detail: '' },
      connections: [
        connection('codex-native', 'Codex — ChatGPT subscription', 'native', 'subscription'),
        connection('codex-gateway', 'Gateway', 'api', 'api'),
      ],
      codexSandboxDefault: 'workspace-write',
    }],
  } as never)
}

function Case() {
  switch (CASE) {
    case 'new-session':
      return <CreateSessionModal open onClose={noop} onCreate={noop} initialCwd="/work/api" />
    case 'new-session-codex-connections':
      return <CreateSessionModal open onClose={noop} onCreate={noop} initialCwd="/work/api" />
    case 'new-session-creating':
      // `isCreating` is the disabled state of Create ("Creating...").
      return <CreateSessionModal open onClose={noop} onCreate={noop} initialCwd="/work/api" isCreating />
    case 'confirm':
      return <ConfirmDialog open title="Discard changes?" message="Unsaved edits will be lost." confirmLabel="Discard" onConfirm={noop} onCancel={noop} />
    case 'confirm-danger':
      return <ConfirmDialog open danger title="Close session?" message="The session will be closed." confirmLabel="Close session" onConfirm={noop} onCancel={noop} />
    case 'directory':
      // A representative shell, not the full production view: production renders
      // DirectoryBrowser inside the New Session modal while browsing. Here it sits in
      // the same Modal with the same content class (so the same width rules), but
      // without the rest of the New Session form around it.
      return (
        <Modal open onClose={noop} title="New Session" contentClassName="modal-content--session-form">
          <DirectoryBrowser
            entries={[{ name: 'api', isDirectory: true }, { name: 'web', isDirectory: true }]}
            currentPath="/work"
            loading={false}
            onNavigate={noop}
            onSelect={noop}
            onCancel={noop}
          />
        </Modal>
      )
    default:
      throw new Error(`modal-buttons-layout fixture: unknown ?case=${CASE}`)
  }
}

createRoot(document.getElementById('root')!).render(<Case />)
