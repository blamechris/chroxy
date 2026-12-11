/**
 * Create Session modal: the reason each unavailable choice is unavailable is
 * visible text tied to its control (#8222).
 *
 *   F - blocked / unsupported connections (disabled options never reach the
 *       "selected connection" line)
 *   G - permission modes other than Auto that the provider cannot honour
 *   H - the disabled Create button points at the reason already on screen
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, fireEvent, cleanup, screen } from '@testing-library/react'

const mockStoreState: Record<string, unknown> = {}

vi.mock('../hooks/usePathAutocomplete', () => ({
  usePathAutocomplete: () => ({ suggestions: [] }),
}))

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector(mockStoreState),
}))

import { CreateSessionModal } from './CreateSessionModal'

const conn = (id: string, label: string, state: string, message: string | null) => ({
  version: 1,
  id,
  label,
  provider: 'claude',
  runtime: { id: 'claude-sdk', version: null },
  accountRef: null,
  authentication: { requested: 'native', observed: 'native' },
  entitlement: { route: 'unknown', status: 'unknown' },
  model: { requested: null, resolved: null },
  execution: { host: 'daemon', inference: 'remote' },
  readiness: { state, reasonCode: null, message, recoveryAction: null },
  provenance: { source: 'configured', observedAt: '2026-09-13T00:00:00.000Z', expiresAt: null },
})

const READY_AUTH = { ready: true, source: 'env', envVar: null, envVars: [], detail: 'ok', hint: '' }

beforeEach(() => {
  for (const k of Object.keys(mockStoreState)) delete mockStoreState[k]
  Object.assign(mockStoreState, {
    defaultProvider: 'claude-sdk',
    defaultModel: null,
    modelsByProvider: {},
    availableProviders: [{ name: 'claude-sdk', capabilities: {}, auth: READY_AUTH }],
    permissionModesByProvider: {},
    environments: [],
    requestDirectoryListing: () => {},
    setDirectoryListingCallback: () => {},
    defaultCwd: null,
  })
})

afterEach(cleanup)

function renderModal() {
  return render(
    <CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} initialCwd="/tmp/x" knownCwds={[]} existingNames={[]} />,
  )
}

function describedText(el: HTMLElement): string[] {
  const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
  return ids.map((id) => {
    const target = document.getElementById(id)
    expect(target, `aria-describedby points at a missing element: ${id}`).not.toBeNull()
    return target!.textContent ?? ''
  })
}

describe('F: blocked connections are listed under the Connection select (#8222)', () => {
  function withConnections(connections: unknown[]) {
    mockStoreState.availableProviders = [{ name: 'claude-sdk', capabilities: {}, auth: READY_AUTH, connections }]
  }

  it('lists each blocked or unsupported connection as label + readiness message', () => {
    withConnections([
      conn('ok', 'Claude subscription', 'ready', 'Ready'),
      conn('api', 'Anthropic API', 'blocked', 'Connection has no configured API credential.'),
      conn('imp', 'Imported agent', 'unsupported', 'Imported authentication is not selectable yet.'),
      conn('unk', 'Unverified', 'unknown', 'Will be verified later.'),
    ])
    renderModal()
    const notes = screen.getAllByTestId('connection-blocked-note')
    expect(notes.map((n) => n.textContent)).toEqual([
      'Anthropic API: Connection has no configured API credential.',
      'Imported agent: Imported authentication is not selectable yet.',
    ])
    const select = document.getElementById('connection-select') as HTMLSelectElement
    // The selected connection (the first, ready) is not blocked: only the notes.
    expect(select.value).toBe('ok')
    expect(describedText(select)).toEqual(notes.map((n) => n.textContent))
  })

  it('does not repeat the selected connection\'s message, but still notes the others, with no dangling id', () => {
    withConnections([
      conn('api', 'Anthropic API', 'blocked', 'Connection has no configured API credential.'),
      conn('imp', 'Imported agent', 'unsupported', 'Imported authentication is not selectable yet.'),
    ])
    renderModal()
    // The first connection is selected (even though blocked): only the other gets a note.
    const select = document.getElementById('connection-select') as HTMLSelectElement
    expect(select.value).toBe('api')
    const notes = screen.getAllByTestId('connection-blocked-note')
    expect(notes.map((n) => n.textContent)).toEqual(['Imported agent: Imported authentication is not selectable yet.'])
    // The selected one is blocked, so its route line is described too, after the notes.
    expect(describedText(select)).toEqual([
      ...notes.map((n) => n.textContent),
      screen.getByTestId('agent-connection-route').textContent,
    ])
  })

  it('a selected blocked connection alone gives no note, and the select is described by its route line', () => {
    withConnections([conn('api', 'Anthropic API', 'blocked', 'No credential.')])
    renderModal()
    expect(screen.queryByTestId('connection-blocked-note')).toBeNull()
    const route = screen.getByTestId('agent-connection-route')
    expect(route.id).toBe('connection-route')
    expect(route.textContent!.endsWith('No credential.')).toBe(true)
    expect(document.getElementById('connection-select')!.getAttribute('aria-describedby')).toBe('connection-route')
  })

  it('an unsupported selected connection is described by its route line too', () => {
    withConnections([conn('imp', 'Imported agent', 'unsupported', 'Imported authentication is not selectable yet.')])
    renderModal()
    expect(document.getElementById('connection-select')!.getAttribute('aria-describedby')).toBe('connection-route')
  })

  it('a selected blocked connection with an empty message gets the same fallback the notes use', () => {
    withConnections([conn('api', 'Anthropic API', 'blocked', null), conn('b2', 'Other', 'blocked', '   ')])
    renderModal()
    expect(screen.getByTestId('agent-connection-route').textContent!.endsWith(' · Not ready.')).toBe(true)
    expect(screen.getByTestId('connection-blocked-note').textContent).toBe('Other: Not ready.')
    const select = document.getElementById('connection-select') as HTMLSelectElement
    expect(describedText(select)).toEqual(['Other: Not ready.', screen.getByTestId('agent-connection-route').textContent])
  })

  it('a selected unsupported connection with an empty message gets the unsupported fallback', () => {
    withConnections([conn('imp', 'Imported agent', 'unsupported', null)])
    renderModal()
    expect(screen.getByTestId('agent-connection-route').textContent!.endsWith(' · Not supported on this host.')).toBe(true)
  })

  it('a ready selected connection keeps its route line out of aria-describedby', () => {
    withConnections([conn('ok', 'Claude subscription', 'ready', 'Ready')])
    renderModal()
    expect(screen.getByTestId('agent-connection-route').id).toBe('connection-route')
    expect(document.getElementById('connection-select')!.hasAttribute('aria-describedby')).toBe(false)
  })

  it('shows nothing and leaves no describedby when none is blocked', () => {
    withConnections([conn('ok', 'Claude subscription', 'ready', 'Ready')])
    renderModal()
    expect(screen.queryByTestId('connection-blocked-note')).toBeNull()
    expect(document.getElementById('connection-select')!.hasAttribute('aria-describedby')).toBe(false)
  })

  it('renders the daemon text as plain text and cuts an over-long message', () => {
    withConnections([
      conn('ok', 'Claude subscription', 'ready', 'Ready'),
      conn('api', 'Anthropic API', 'blocked', `<b>bold</b> ${'z'.repeat(400)}`),
    ])
    renderModal()
    const note = screen.getByTestId('connection-blocked-note')
    expect(note.querySelector('b')).toBeNull()
    expect(note.textContent!.startsWith('Anthropic API: <b>bold</b>')).toBe(true)
    expect(note.textContent!.length).toBeLessThan(260)
    expect(note.textContent!.endsWith('…')).toBe(true)
  })
})

describe('G: unsupported permission modes are explained in the note slot (#8222)', () => {
  function tuiProvider(capabilities: Record<string, unknown>) {
    mockStoreState.defaultProvider = 'claude-tui'
    mockStoreState.availableProviders = [{ name: 'claude-tui', capabilities, auth: READY_AUTH }]
  }
  function openAdvanced() {
    fireEvent.click(document.querySelector('.advanced-toggle-btn') as HTMLElement)
  }

  it('says Plan is not available for the provider, and the select is described by it', () => {
    tuiProvider({ permissionFloor: true, autoPermissionMode: true, planMode: false })
    renderModal()
    openAdvanced()
    const note = screen.getByTestId('permission-mode-auto-note')
    expect(note.textContent).toBe('Plan is not available for Claude Code (TUI).')
    const select = screen.getByLabelText('Permission mode') as HTMLSelectElement
    expect(select.getAttribute('aria-describedby')).toBe('permission-mode-hint permission-mode-auto-note')
    expect(describedText(select)[1]).toBe(note.textContent)
  })

  it('uses the plain mode name when the roster label carries the daemon\'s "(unavailable)" suffix', () => {
    tuiProvider({ permissionFloor: true, autoPermissionMode: true, planMode: false })
    mockStoreState.permissionModesByProvider = {
      'claude-tui': [
        { id: 'approve', label: 'Approve', supported: true, enforcement: 'chroxy' },
        { id: 'plan', label: 'Plan (unavailable)', supported: false, enforcement: 'unsupported' },
      ],
    }
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'claude-tui' }]
    mockStoreState.activeSessionId = 's1'
    renderModal()
    openAdvanced()
    expect(screen.getByTestId('permission-mode-auto-note').textContent).toBe('Plan is not available for Claude Code (TUI).')
  })

  it('names the mode by its fixed name, not by the label the roster carries', () => {
    tuiProvider({ permissionFloor: true, autoPermissionMode: true, planMode: false })
    mockStoreState.permissionModesByProvider = {
      'claude-tui': [
        { id: 'approve', label: 'Approve', supported: true, enforcement: 'chroxy' },
        { id: 'plan', label: 'Planning mode', supported: false, enforcement: 'unsupported' },
      ],
    }
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'claude-tui' }]
    mockStoreState.activeSessionId = 's1'
    renderModal()
    openAdvanced()
    expect(screen.getByTestId('permission-mode-auto-note').textContent).toBe('Plan is not available for Claude Code (TUI).')
  })

  it('keeps the Auto text and adds the other mode after it', () => {
    tuiProvider({ permissionFloor: true, autoPermissionMode: false, planMode: false })
    renderModal()
    openAdvanced()
    const text = screen.getByTestId('permission-mode-auto-note').textContent!
    expect(text.startsWith('Auto is unavailable for Claude Code (TUI): its adapter cannot intercept protected-path or secret-read actions before execution.')).toBe(true)
    expect(text.endsWith(' Plan is not available for Claude Code (TUI).')).toBe(true)
  })

  it('has no note and only the hint in aria-describedby when every mode is available', () => {
    tuiProvider({ permissionFloor: true, autoPermissionMode: true, planMode: true })
    renderModal()
    openAdvanced()
    expect(screen.queryByTestId('permission-mode-auto-note')).toBeNull()
    expect(screen.getByLabelText('Permission mode').getAttribute('aria-describedby')).toBe('permission-mode-hint')
  })
})

describe('H: the disabled Create button points at the reason on screen (#8222)', () => {
  const UNREADY = { ready: false, source: 'none', envVar: null, envVars: [], detail: 'Not configured — set OPENAI_API_KEY', hint: 'set OPENAI_API_KEY' }
  const createButton = () => screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement

  it('provider not ready: aria-describedby resolves to the fix hint', () => {
    mockStoreState.defaultProvider = 'codex'
    mockStoreState.availableProviders = [{ name: 'codex', capabilities: {}, auth: UNREADY }]
    renderModal()
    expect(createButton().disabled).toBe(true)
    const [text] = describedText(createButton())
    expect(text).toContain('set OPENAI_API_KEY')
    expect(document.getElementById(createButton().getAttribute('aria-describedby')!)).toBe(screen.getByTestId('provider-fix-hint'))
  })

  it('connection blocked: described by the fix hint too', () => {
    mockStoreState.availableProviders = [{
      name: 'claude-sdk', capabilities: {}, auth: READY_AUTH,
      connections: [conn('api', 'Anthropic API', 'blocked', 'No credential.')],
    }]
    renderModal()
    expect(createButton().disabled).toBe(true)
    expect(createButton().getAttribute('aria-describedby')).toBe('provider-fix-hint')
    expect(screen.getByTestId('provider-fix-hint')).toBeInTheDocument()
  })

  it('no provider chosen: described by the visible "choose a provider" notice', () => {
    mockStoreState.defaultProvider = 'claude-tui'
    mockStoreState.availableProviders = [{ name: 'codex', capabilities: {}, auth: READY_AUTH }, { name: 'claude-sdk', capabilities: {}, auth: READY_AUTH }]
    renderModal()
    expect(createButton().disabled).toBe(true)
    const [text] = describedText(createButton())
    expect(text).toContain('Choose one to continue')
    expect(document.getElementById(createButton().getAttribute('aria-describedby')!)).toBe(screen.getByTestId('provider-not-offered-notice'))
  })

  it('enabled: no aria-describedby', () => {
    renderModal()
    expect(createButton().disabled).toBe(false)
    expect(createButton().hasAttribute('aria-describedby')).toBe(false)
  })

  it('choosing a provider removes the notice and the describedby together', () => {
    mockStoreState.defaultProvider = 'claude-tui'
    mockStoreState.availableProviders = [{ name: 'claude-sdk', capabilities: {}, auth: READY_AUTH }]
    renderModal()
    expect(createButton().getAttribute('aria-describedby')).toBe('provider-not-offered-notice')
    fireEvent.change(screen.getByLabelText('Select provider'), { target: { value: 'claude-sdk' } })
    expect(screen.queryByTestId('provider-not-offered-notice')).toBeNull()
    expect(createButton().hasAttribute('aria-describedby')).toBe(false)
  })
})
