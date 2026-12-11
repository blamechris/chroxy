/**
 * Tests for the codex-only sandbox selector on the Create Session modal (#6689).
 *
 * The control MUST:
 *   - render only when the active provider is `codex`
 *   - default to the "Default" option (empty value) on fresh open, which
 *     forwards NO `codexSandbox` so the daemon's CHROXY_CODEX_SANDBOX floor
 *     (else workspace-write) is honored instead of being silently overridden
 *     (#6903 — parity with the mobile app's Default-provider omit path)
 *   - forward the chosen mode as `codexSandbox` for a codex session
 *   - NOT forward `codexSandbox` for a non-codex provider
 *
 * The options + labels are single-sourced from `@chroxy/protocol`'s
 * `CODEX_SANDBOX_MODE_META`, so a drift there would surface here.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

vi.mock('../hooks/usePathAutocomplete', () => ({
  usePathAutocomplete: () => ({ suggestions: [] }),
}))

const CODEX_PROVIDER = {
  name: 'codex',
  capabilities: {},
  auth: { ready: true, source: 'static', detail: '' },
}
const SDK_PROVIDER = {
  name: 'claude-sdk',
  capabilities: {},
  auth: { ready: true, source: 'static', detail: '' },
}

function mockStore(defaultProvider: string, providers = [CODEX_PROVIDER, SDK_PROVIDER]) {
  vi.doMock('../store/connection', () => ({
    useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        defaultProvider,
        defaultModel: null,
        modelsByProvider: {},
        availableProviders: providers,
        permissionModesByProvider: {},
        environments: [],
        requestDirectoryListing: () => {},
        setDirectoryListingCallback: () => {},
        defaultCwd: null,
      }),
  }))
}

afterEach(() => {
  cleanup()
  vi.resetModules()
  vi.doUnmock('../store/connection')
})

const baseProps = {
  open: true,
  onClose: vi.fn(),
  initialCwd: '/Users/me/projects',
  knownCwds: [] as string[],
  existingNames: [] as string[],
}

async function loadModal() {
  const mod = await import('./CreateSessionModal')
  return mod.CreateSessionModal
}

function openAdvanced() {
  fireEvent.click(screen.getByRole('button', { name: /advanced/i }))
}

describe('CreateSessionModal codex sandbox selector (#6689)', () => {
  it('renders the sandbox selector when the active provider is codex', async () => {
    mockStore('codex')
    const CreateSessionModal = await loadModal()
    render(<CreateSessionModal {...baseProps} onCreate={vi.fn()} />)
    openAdvanced()
    expect(screen.getByTestId('codex-sandbox-field')).toBeInTheDocument()
    expect(screen.getByTestId('codex-sandbox-select')).toBeInTheDocument()
  })

  it('does NOT render the selector for a non-codex provider (claude-sdk)', async () => {
    mockStore('claude-sdk')
    const CreateSessionModal = await loadModal()
    render(<CreateSessionModal {...baseProps} onCreate={vi.fn()} />)
    openAdvanced()
    expect(screen.queryByTestId('codex-sandbox-field')).not.toBeInTheDocument()
    expect(screen.queryByTestId('codex-sandbox-select')).not.toBeInTheDocument()
  })

  it('defaults to the "Default" (omit) option on fresh open (#6903)', async () => {
    mockStore('codex')
    const CreateSessionModal = await loadModal()
    render(<CreateSessionModal {...baseProps} onCreate={vi.fn()} />)
    openAdvanced()
    const select = screen.getByTestId('codex-sandbox-select') as HTMLSelectElement
    // '' is the "Default" option — it forwards no codexSandbox.
    expect(select.value).toBe('')
  })

  it('offers a Default option plus all three sandbox modes (#6903)', async () => {
    mockStore('codex')
    const CreateSessionModal = await loadModal()
    render(<CreateSessionModal {...baseProps} onCreate={vi.fn()} />)
    openAdvanced()
    const select = screen.getByTestId('codex-sandbox-select') as HTMLSelectElement
    const values = Array.from(select.options).map((o) => o.value)
    expect(values).toEqual(['', 'read-only', 'workspace-write', 'danger-full-access'])
  })

  it('omits codexSandbox by default so the daemon env floor is honored (#6903)', async () => {
    mockStore('codex')
    const CreateSessionModal = await loadModal()
    const onCreate = vi.fn()
    render(<CreateSessionModal {...baseProps} onCreate={onCreate} />)
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    expect(onCreate).toHaveBeenCalledTimes(1)
    // Provider is codex, but the untouched "Default" selection forwards no
    // codexSandbox — the server's resolveCodexSandbox honors CHROXY_CODEX_SANDBOX.
    expect(onCreate.mock.calls[0]![0].provider).toBe('codex')
    expect(onCreate.mock.calls[0]![0].codexSandbox).toBeUndefined()
  })

  it('omits codexSandbox again when the Default option is re-selected (#6903)', async () => {
    mockStore('codex')
    const CreateSessionModal = await loadModal()
    const onCreate = vi.fn()
    render(<CreateSessionModal {...baseProps} onCreate={onCreate} />)
    openAdvanced()
    const select = screen.getByTestId('codex-sandbox-select') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'read-only' } })
    fireEvent.change(select, { target: { value: '' } })
    expect(select.value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(onCreate.mock.calls[0]![0].provider).toBe('codex')
    expect(onCreate.mock.calls[0]![0].codexSandbox).toBeUndefined()
  })

  it('forwards the chosen sandbox mode when changed', async () => {
    mockStore('codex')
    const CreateSessionModal = await loadModal()
    const onCreate = vi.fn()
    render(<CreateSessionModal {...baseProps} onCreate={onCreate} />)
    openAdvanced()
    const select = screen.getByTestId('codex-sandbox-select') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'read-only' } })
    expect(select.value).toBe('read-only')
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(onCreate.mock.calls[0]![0]).toMatchObject({
      provider: 'codex',
      codexSandbox: 'read-only',
    })
  })

  it('does NOT forward codexSandbox for a non-codex provider', async () => {
    mockStore('claude-sdk')
    const CreateSessionModal = await loadModal()
    const onCreate = vi.fn()
    render(<CreateSessionModal {...baseProps} onCreate={onCreate} />)
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(onCreate.mock.calls[0]![0].codexSandbox).toBeUndefined()
  })
})

describe('Default sandbox option names what the daemon resolves (#8611)', () => {
  const defaultOption = (select: HTMLSelectElement) => select.options[0]!

  it('shows the reported value with the readable mode name', async () => {
    mockStore('codex', [{ ...CODEX_PROVIDER, codexSandboxDefault: 'workspace-write' } as typeof CODEX_PROVIDER, SDK_PROVIDER])
    const CreateSessionModal = await loadModal()
    render(<CreateSessionModal {...baseProps} onCreate={vi.fn()} />)
    openAdvanced()
    const option = defaultOption(screen.getByTestId('codex-sandbox-select') as HTMLSelectElement)
    expect(option.value).toBe('')
    expect(option.textContent).toBe('Default — Workspace write')
    expect(option.title).toBe('Default — Workspace write')
  })

  it('follows whatever the daemon reports', async () => {
    mockStore('codex', [{ ...CODEX_PROVIDER, codexSandboxDefault: 'read-only' } as typeof CODEX_PROVIDER, SDK_PROVIDER])
    const CreateSessionModal = await loadModal()
    render(<CreateSessionModal {...baseProps} onCreate={vi.fn()} />)
    openAdvanced()
    const option = defaultOption(screen.getByTestId('codex-sandbox-select') as HTMLSelectElement)
    expect(option.textContent).toBe('Default — Read-only')
  })

  it('falls back to generic text when the daemon reports nothing', async () => {
    mockStore('codex')
    const CreateSessionModal = await loadModal()
    render(<CreateSessionModal {...baseProps} onCreate={vi.fn()} />)
    openAdvanced()
    const option = defaultOption(screen.getByTestId('codex-sandbox-select') as HTMLSelectElement)
    expect(option.textContent).toBe('Default (daemon setting)')
  })
})
