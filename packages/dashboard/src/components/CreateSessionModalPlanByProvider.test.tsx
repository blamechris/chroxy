/**
 * Create Session modal: the permission select describes the provider chosen in
 * the dialog, not the one the active session runs on (#9729).
 *
 * The client holds a permission-mode roster only for the active session's
 * provider (#7760), so before this the dialog listed Plan as selectable for
 * every provider when no session existed, and dropped Plan altogether when the
 * active session's provider had none. The provider list is in the shape the
 * daemon sends it: each provider carries its own `capabilities`.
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

const READY_AUTH = { ready: true, source: 'env', envVar: null, envVars: [], detail: 'ok', hint: '' }

// A provider with plan mode and one without, as `auth_bootstrap` lists them.
const WITH_PLAN = {
  name: 'claude-sdk',
  label: 'Claude Code (SDK)',
  capabilities: { permissionFloor: true, autoPermissionMode: true, planMode: true },
  auth: READY_AUTH,
}
const NO_PLAN = {
  name: 'smoke-acp',
  label: 'Smoke ACP',
  capabilities: { permissionFloor: true, autoPermissionMode: true, planMode: false },
  auth: READY_AUTH,
}

beforeEach(() => {
  for (const k of Object.keys(mockStoreState)) delete mockStoreState[k]
  Object.assign(mockStoreState, {
    defaultProvider: 'claude-sdk',
    defaultModel: null,
    modelsByProvider: {},
    availableProviders: [WITH_PLAN, NO_PLAN],
    permissionModesByProvider: {},
    sessions: [],
    activeSessionId: null,
    environments: [],
    requestDirectoryListing: () => {},
    setDirectoryListingCallback: () => {},
    defaultCwd: null,
  })
})

afterEach(cleanup)

function renderModal() {
  const onCreate = vi.fn()
  const view = render(
    <CreateSessionModal open onClose={vi.fn()} onCreate={onCreate} initialCwd="/tmp/x" knownCwds={[]} existingNames={[]} />,
  )
  fireEvent.click(view.container.querySelector('.advanced-toggle-btn') as HTMLElement)
  return { ...view, onCreate }
}

function permissionSelect(): HTMLSelectElement {
  return screen.getByLabelText('Permission mode') as HTMLSelectElement
}

function planOption(): HTMLOptionElement {
  const option = Array.from(permissionSelect().options).find((o) => o.value === 'plan')
  expect(option, 'Plan must be listed').toBeTruthy()
  return option!
}

function chooseProvider(name: string) {
  fireEvent.change(screen.getByLabelText('Select provider'), { target: { value: name } })
}

describe('no session on the daemon', () => {
  it('lists Plan selectable for a provider with plan mode', () => {
    renderModal()
    expect(planOption().disabled).toBe(false)
    expect(planOption().textContent).toBe('Plan')
  })

  it('lists Plan disabled and labelled for a provider with no plan mode', () => {
    mockStoreState.defaultProvider = 'smoke-acp'
    renderModal()
    expect(planOption().disabled).toBe(true)
    expect(planOption().textContent).toBe('Plan (not available for smoke-acp)')
  })
})

describe('an active session on a provider with no plan mode', () => {
  beforeEach(() => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'smoke-acp' }]
    mockStoreState.activeSessionId = 's1'
    // The only roster held is the active provider's; it carries no Plan entry.
    mockStoreState.permissionModesByProvider = {
      'smoke-acp': [
        { id: 'approve', label: 'Approve', supported: true, enforcement: 'chroxy' },
        { id: 'acceptEdits', label: 'Accept Edits', supported: true, enforcement: 'chroxy' },
        { id: 'auto', label: 'Auto', supported: true, enforcement: 'chroxy' },
      ],
    }
  })

  it('still offers Plan selectable for a provider that supports it', () => {
    renderModal()
    expect(planOption().disabled).toBe(false)
  })

  it('lists Plan disabled and labelled for the active provider itself', () => {
    mockStoreState.defaultProvider = 'smoke-acp'
    renderModal()
    expect(planOption().disabled).toBe(true)
    expect(planOption().textContent).toBe('Plan (not available for smoke-acp)')
  })
})

describe('an active session on a provider WITH plan mode', () => {
  it('lists Plan disabled and labelled when a provider with no plan mode is chosen', () => {
    mockStoreState.sessions = [{ sessionId: 's1', provider: 'claude-sdk' }]
    mockStoreState.activeSessionId = 's1'
    mockStoreState.permissionModesByProvider = {
      'claude-sdk': [
        { id: 'approve', label: 'Approve', supported: true, enforcement: 'chroxy' },
        { id: 'plan', label: 'Plan', supported: true, enforcement: 'chroxy' },
      ],
    }
    renderModal()
    expect(planOption().disabled).toBe(false)
    chooseProvider('smoke-acp')
    expect(planOption().disabled).toBe(true)
    expect(planOption().textContent).toBe('Plan (not available for smoke-acp)')
  })
})

describe('changing the provider', () => {
  it('resets a picked mode the new provider cannot honour, visibly', () => {
    const { onCreate } = renderModal()
    fireEvent.change(permissionSelect(), { target: { value: 'plan' } })
    expect(permissionSelect().value).toBe('plan')
    chooseProvider('smoke-acp')
    expect(permissionSelect().value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: /create/i }))
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(onCreate.mock.calls[0]![0].permissionMode).toBeUndefined()
  })

  it('keeps a picked mode both providers can honour', () => {
    renderModal()
    fireEvent.change(permissionSelect(), { target: { value: 'acceptEdits' } })
    chooseProvider('smoke-acp')
    expect(permissionSelect().value).toBe('acceptEdits')
  })

  it('sends Plan when the chosen provider supports it', () => {
    const { onCreate } = renderModal()
    fireEvent.change(permissionSelect(), { target: { value: 'plan' } })
    fireEvent.click(screen.getByRole('button', { name: /create/i }))
    expect(onCreate.mock.calls[0]![0].permissionMode).toBe('plan')
  })
})

describe('Auto is unchanged', () => {
  it('stays disabled with its own wording when the server gate is off', () => {
    mockStoreState.serverCapabilities = { autoPermissionMode: false }
    renderModal()
    const auto = Array.from(permissionSelect().options).find((o) => o.value === 'auto')!
    expect(auto.disabled).toBe(true)
    expect(auto.textContent).toBe('Auto (disabled on this server)')
  })
})
