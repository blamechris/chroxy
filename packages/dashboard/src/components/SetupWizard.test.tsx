/**
 * Tests for SetupWizard (#6787) — wires get_setup_state / check_dependencies
 * / save_setup_config to a first-run onboarding panel.
 *
 * Mocks `window.__TAURI_INTERNALS__.invoke` the same way useVoiceInput.test.ts
 * does, since SetupWizard talks to Tauri commands directly rather than
 * through a WS-driven store.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { SetupWizard } from './SetupWizard'
import { useConnectionStore } from '../store/connection'

type InvokeResponses = {
  setupState?: unknown
  dependencies?: unknown
  saveSetupConfigImpl?: (args: Record<string, unknown>) => unknown
}

let mockInvoke: ReturnType<typeof vi.fn>

function setupTauriMock(responses: InvokeResponses) {
  mockInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'get_setup_state') return responses.setupState
    if (cmd === 'check_dependencies') return responses.dependencies
    if (cmd === 'save_setup_config') {
      if (responses.saveSetupConfigImpl) return responses.saveSetupConfigImpl(args || {})
      return undefined
    }
    if (cmd === 'start_server') return undefined
    return undefined
  })

  Object.defineProperty(window, '__TAURI_INTERNALS__', {
    value: { invoke: mockInvoke },
    writable: true,
    configurable: true,
  })
}

function clearTauriMock() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
}

const PASSING_DEPS = {
  node22: { found: true, path: '/usr/local/bin/node', version: 'v22.13.0' },
  cloudflared: { found: true },
  claude: { found: true, version: '1.0.0' },
  codex: { found: true, version: 'codex-cli 0.1.0' },
  gemini: { found: true, version: '0.2.0' },
}

const FAILING_DEPS = {
  node22: { found: false, path: null, version: null },
  cloudflared: { found: false },
  claude: { found: false, version: null },
  codex: { found: false, version: null },
  gemini: { found: false, version: null },
}

afterEach(() => {
  cleanup()
  useConnectionStore.setState({ defaultProvider: 'claude-sdk', defaultProviderSource: 'builtin' })
  clearTauriMock()
})

describe('SetupWizard', () => {
  it('renders nothing outside Tauri (plain web dashboard, #6787)', async () => {
    // No __TAURI_INTERNALS__ defined at all.
    render(<SetupWizard />)
    expect(screen.queryByTestId('setup-wizard')).not.toBeInTheDocument()
    // Give any stray effects a tick to settle before asserting stability.
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByTestId('setup-wizard')).not.toBeInTheDocument()
  })

  it('renders nothing when setup is already complete (isFirstRun: false)', async () => {
    setupTauriMock({ setupState: { isFirstRun: false, port: 8765, tunnelMode: 'none', isRunning: true } })
    render(<SetupWizard />)
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('get_setup_state', undefined))
    expect(screen.queryByTestId('setup-wizard')).not.toBeInTheDocument()
    // check_dependencies must never be called when the wizard doesn't show.
    expect(mockInvoke).not.toHaveBeenCalledWith('check_dependencies', undefined)
  })

  it('renders the wizard on first run and shows pass/fail dependency rows', async () => {
    setupTauriMock({
      setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
      dependencies: FAILING_DEPS,
    })
    render(<SetupWizard />)

    await screen.findByTestId('setup-wizard')

    await waitFor(() => {
      expect(screen.getByTestId('setup-wizard-dep-node')).toHaveClass('setup-wizard-dep-row--fail')
      expect(screen.getByTestId('setup-wizard-dep-cloudflared')).toHaveClass('setup-wizard-dep-row--fail')
      expect(screen.getByTestId('setup-wizard-dep-claude')).toHaveClass('setup-wizard-dep-row--fail')
    })
    // #6814 review — the fail state is conveyed by color + glyph visually,
    // so each row must also carry the state as (visually-hidden) text.
    expect(screen.getByTestId('setup-wizard-dep-node')).toHaveTextContent('Node.js: missing')
    expect(screen.getByTestId('setup-wizard-dep-cloudflared')).toHaveTextContent('cloudflared: missing')
    expect(screen.getByTestId('setup-wizard-dep-claude')).toHaveTextContent('Claude Code (CLI): not found')
  })

  it.each([
    'Its node:sqlite module could not be loaded.',
    'Node startup options failed.',
    'Change or remove nodePath in /custom/desktop-settings.json. Then reopen Chroxy.',
  ])('shows the specific refusal for an installed Node.js: %s', async (error) => {
    setupTauriMock({
      setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
      dependencies: { ...PASSING_DEPS, node22: { found: true, path: '/installed/node', error } },
    })
    render(<SetupWizard />)
    const row = await screen.findByTestId('setup-wizard-dep-node')
    await waitFor(() => expect(row).toHaveClass('setup-wizard-dep-row--fail'))
    expect(row).toHaveTextContent('Node.js: check failed')
    expect(row).toHaveTextContent(error)
    expect(row).not.toHaveTextContent('missing')
    expect(row).not.toHaveTextContent('Settings → Node.js path')
  })

  it('shows dependency-command failure without install advice', async () => {
    setupTauriMock({ setupState: { isFirstRun: true }, dependencies: null })
    render(<SetupWizard />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Dependency check failed. Try Re-check.')
    const row = screen.getByTestId('setup-wizard-dep-node')
    expect(row).toHaveTextContent('check failed')
    expect(row).not.toHaveTextContent('Install')
    expect(row).not.toHaveTextContent('not checked')
  })

  it('shows a server-file error separately from a successful Node check', async () => {
    setupTauriMock({ setupState: { isFirstRun: true }, dependencies: { ...PASSING_DEPS, serverError: 'Could not find chroxy server.' } })
    render(<SetupWizard />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not find chroxy server.')
    const row = screen.getByTestId('setup-wizard-dep-node')
    expect(row).toHaveClass('setup-wizard-dep-row--pass')
    expect(row).not.toHaveTextContent('Could not find chroxy server.')
  })

  it('keeps an infrastructure refusal off the Node row and gives no install advice', async () => {
    setupTauriMock({ setupState: { isFirstRun: true }, dependencies: { ...PASSING_DEPS, serverError: 'The Chroxy server file could not be resolved.', node22: { found: true, checked: false } } })
    render(<SetupWizard />)
    expect(await screen.findByRole('alert')).toHaveTextContent('The Chroxy server file could not be resolved.')
    const row = screen.getByTestId('setup-wizard-dep-node')
    expect(row).toHaveTextContent('check failed')
    expect(row).not.toHaveTextContent('Install')
    expect(row).not.toHaveTextContent('could not be resolved')
  })

  it.each([true, false])('gives no install hint when Node was not checked (found: %s)', async (found) => {
    setupTauriMock({ setupState: { isFirstRun: true }, dependencies: { ...PASSING_DEPS, node22: { found, checked: false } } })
    render(<SetupWizard />)
    const row = await screen.findByTestId('setup-wizard-dep-node')
    await waitFor(() => expect(row).toHaveTextContent('check failed'))
    expect(row).not.toHaveTextContent('Install')
    expect(row).not.toHaveTextContent('not found')
  })

  it('uses install wording when Node.js was not found', async () => {
    setupTauriMock({ setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false }, dependencies: FAILING_DEPS })
    render(<SetupWizard />)
    const row = await screen.findByTestId('setup-wizard-dep-node')
    await waitFor(() => expect(row).toHaveClass('setup-wizard-dep-row--fail'))
    expect(row).toHaveTextContent('Install Node.js')
    expect(row).not.toHaveTextContent('Upgrade')
  })

  it('shows passing dependency rows when all tools are found', async () => {
    setupTauriMock({
      setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
      dependencies: PASSING_DEPS,
    })
    render(<SetupWizard />)

    await screen.findByTestId('setup-wizard')

    await waitFor(() => {
      expect(screen.getByTestId('setup-wizard-dep-node')).toHaveClass('setup-wizard-dep-row--pass')
      expect(screen.getByTestId('setup-wizard-dep-cloudflared')).toHaveClass('setup-wizard-dep-row--pass')
      expect(screen.getByTestId('setup-wizard-dep-claude')).toHaveClass('setup-wizard-dep-row--pass')
    })
    expect(screen.getByText(/v22\.13\.0/)).toBeInTheDocument()
    // #6814 review — accessible state text for the pass state.
    expect(screen.getByTestId('setup-wizard-dep-node')).toHaveTextContent('Node.js: found')
    expect(screen.getByTestId('setup-wizard-dep-cloudflared')).toHaveTextContent('cloudflared: found')
    expect(screen.getByTestId('setup-wizard-dep-claude')).toHaveTextContent('Claude Code (CLI): ready')
  })

  it('moves focus into the dialog when the wizard appears (#6814 review)', async () => {
    setupTauriMock({
      setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
      dependencies: PASSING_DEPS,
    })
    render(<SetupWizard />)

    await screen.findByTestId('setup-wizard')

    // The shared Modal focuses the first focusable control on open and traps
    // Tab inside; assert focus actually landed within the dialog.
    const dialog = screen.getByRole('dialog')
    await waitFor(() => {
      expect(dialog).toContainElement(document.activeElement as HTMLElement)
    })
  })

  it('re-check button re-invokes check_dependencies', async () => {
    setupTauriMock({
      setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
      dependencies: FAILING_DEPS,
    })
    render(<SetupWizard />)
    await screen.findByTestId('setup-wizard')
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('check_dependencies', undefined))

    const callsBefore = mockInvoke.mock.calls.filter(([cmd]) => cmd === 'check_dependencies').length
    fireEvent.click(screen.getByTestId('setup-wizard-recheck'))

    await waitFor(() => {
      const callsAfter = mockInvoke.mock.calls.filter(([cmd]) => cmd === 'check_dependencies').length
      expect(callsAfter).toBeGreaterThan(callsBefore)
    })
  })

  it('finish calls save_setup_config with the chosen port + tunnel mode, then hides', async () => {
    setupTauriMock({
      setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
      dependencies: PASSING_DEPS,
    })
    render(<SetupWizard />)
    await screen.findByTestId('setup-wizard')

    fireEvent.change(screen.getByTestId('setup-wizard-port'), { target: { value: '9090' } })
    fireEvent.change(screen.getByTestId('setup-wizard-tunnel-mode'), { target: { value: 'quick' } })
    fireEvent.click(screen.getByTestId('setup-wizard-finish'))

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('save_setup_config', { port: 9090, tunnelMode: 'quick' })
    })
    await waitFor(() => expect(screen.queryByTestId('setup-wizard')).not.toBeInTheDocument())
    // Finishing also starts the embedded server, mirroring the existing
    // "Start Server" affordance.
    expect(mockInvoke).toHaveBeenCalledWith('start_server', undefined)
  })

  it('surfaces a save error and keeps the wizard open on failure', async () => {
    setupTauriMock({
      setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
      dependencies: PASSING_DEPS,
      saveSetupConfigImpl: () => {
        throw new Error('disk full')
      },
    })
    render(<SetupWizard />)
    await screen.findByTestId('setup-wizard')

    fireEvent.click(screen.getByTestId('setup-wizard-finish'))

    await screen.findByTestId('setup-wizard-error')
    expect(screen.getByTestId('setup-wizard')).toBeInTheDocument()
  })

  describe('provider guidance (#8782)', () => {
    const FIRST_RUN = { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false }
    const ONLY_CODEX = {
      node22: { found: true, path: '/usr/local/bin/node', version: 'v22.13.0' },
      cloudflared: { found: false },
      claude: { found: false, version: null },
      codex: { found: true, version: 'codex-cli 0.154.0' },
      gemini: { found: false, version: null },
    }

    it('renders the required group and the AI providers group', async () => {
      setupTauriMock({ setupState: FIRST_RUN, dependencies: PASSING_DEPS })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      expect(screen.getByText('Required to run Chroxy')).toBeInTheDocument()
      expect(screen.getByText('AI providers (set up at least one)')).toBeInTheDocument()
      const providers = screen.getByTestId('setup-wizard-providers')
      expect(providers).toContainElement(screen.getByTestId('setup-wizard-dep-claude'))
      expect(providers).toContainElement(screen.getByTestId('setup-wizard-dep-codex'))
      expect(providers).toContainElement(screen.getByTestId('setup-wizard-dep-gemini'))
      expect(providers).not.toContainElement(screen.getByTestId('setup-wizard-dep-node'))
      expect(screen.getByTestId('setup-wizard-api-providers')).toHaveTextContent('later in Settings')
    })

    it('with only Codex found, shows Codex ready and never says Claude is required', async () => {
      setupTauriMock({ setupState: FIRST_RUN, dependencies: ONLY_CODEX })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      await waitFor(() => {
        expect(screen.getByTestId('setup-wizard-dep-codex')).toHaveTextContent('Codex (CLI): ready')
      })
      expect(screen.getByTestId('setup-wizard-dep-claude')).toHaveTextContent('Claude Code (CLI): not found')
      expect(screen.getByTestId('setup-wizard-dep-claude')).toHaveTextContent('npm install -g @anthropic-ai/claude-code')
      expect(screen.queryByTestId('setup-wizard-no-provider')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'AI providers (set up at least one)' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Required to run Chroxy' })).toBeInTheDocument()
      // The required group lists exactly Node and cloudflared, never a provider.
      const required = screen.getByTestId('setup-wizard-dep-node').closest('ul') as HTMLElement
      expect(required.querySelectorAll('li')).toHaveLength(2)
      expect(required.textContent ?? '').not.toMatch(/claude|codex|gemini/i)
      expect(screen.getByTestId('setup-wizard').textContent ?? '').not.toMatch(/required[^.]*claude|claude[^.]*required/i)
    })

    it('with no provider found, says to set one up and still lets setup finish', async () => {
      setupTauriMock({ setupState: FIRST_RUN, dependencies: FAILING_DEPS })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      const note = await screen.findByTestId('setup-wizard-no-provider')
      expect(note).toHaveTextContent('Set up at least one provider')
      expect(note).toHaveTextContent('still finish setup')
      expect(screen.getByTestId('setup-wizard-finish')).toBeEnabled()
    })

    it('lists the configured default provider first and marks it default', async () => {
      useConnectionStore.setState({ defaultProvider: 'gemini', defaultProviderSource: 'user' })
      setupTauriMock({ setupState: FIRST_RUN, dependencies: PASSING_DEPS })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      const rows = screen.getByTestId('setup-wizard-providers').querySelectorAll('li')
      expect(rows[0]).toHaveAttribute('data-testid', 'setup-wizard-dep-gemini')
      expect(rows[0]).toHaveTextContent('(default)')
      expect(rows[1]).not.toHaveTextContent('(default)')
    })

    it('does not mark the built-in fallback as a configured default', async () => {
      setupTauriMock({ setupState: FIRST_RUN, dependencies: PASSING_DEPS })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      expect(screen.getByTestId('setup-wizard-providers').textContent ?? '').not.toContain('(default)')
    })

    it('an older desktop payload without codex/gemini renders those rows as not found', async () => {
      setupTauriMock({
        setupState: FIRST_RUN,
        dependencies: { node22: { found: true, path: '/n', version: 'v22.13.0' }, cloudflared: { found: true }, claude: { found: false, version: null } },
      })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      await waitFor(() => expect(screen.getByTestId('setup-wizard-dep-claude')).toHaveClass('setup-wizard-dep-row--fail'))
      expect(screen.getByTestId('setup-wizard-dep-codex')).toHaveTextContent('npm install -g @openai/codex')
      expect(screen.getByTestId('setup-wizard-dep-gemini')).toHaveTextContent('npm install -g @google/gemini-cli')
      expect(screen.getByTestId('setup-wizard-finish')).toBeEnabled()
    })

    it.each(['claude-cli', 'claude-tui', 'claude-sdk', 'claude-channel'])('marks the Claude CLI row default for %s', async (id) => {
      useConnectionStore.setState({ defaultProvider: id, defaultProviderSource: 'user' })
      setupTauriMock({ setupState: FIRST_RUN, dependencies: PASSING_DEPS })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      const rows = screen.getByTestId('setup-wizard-providers').querySelectorAll('li')
      expect(rows[0]).toHaveAttribute('data-testid', 'setup-wizard-dep-claude')
      expect(rows[0]).toHaveTextContent('(default)')
    })

    it.each(['claude-byok', 'docker-byok'])('does not mark any CLI row default for API-key provider %s', async (id) => {
      useConnectionStore.setState({ defaultProvider: id, defaultProviderSource: 'user' })
      setupTauriMock({ setupState: FIRST_RUN, dependencies: PASSING_DEPS })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      expect(screen.getByTestId('setup-wizard-providers').textContent ?? '').not.toContain('(default)')
      expect(screen.getByTestId('setup-wizard-api-providers')).toHaveTextContent('Your default provider (')
    })
  })
})

describe('SetupWizard tap targets (#8782)', () => {
  it('gives the buttons, port input and tunnel select a 44px floor', async () => {
    const style = document.createElement('style')
    style.textContent = fs.readFileSync(path.resolve(__dirname, './SetupWizard.css'), 'utf-8')
    document.head.appendChild(style)
    try {
      setupTauriMock({
        setupState: { isFirstRun: true, port: 8765, tunnelMode: 'none', isRunning: false },
        dependencies: PASSING_DEPS,
      })
      render(<SetupWizard />)
      await screen.findByTestId('setup-wizard')
      for (const id of ['setup-wizard-recheck', 'setup-wizard-finish', 'setup-wizard-port', 'setup-wizard-tunnel-mode']) {
        const minHeight = Number.parseFloat(getComputedStyle(screen.getByTestId(id)).minHeight)
        expect(minHeight >= 44, `${id}: min-height resolved to ${minHeight}`).toBe(true)
      }
      // WebKit ignores min-height on a native select: it must be restyled.
      const select = getComputedStyle(screen.getByTestId('setup-wizard-tunnel-mode')) as CSSStyleDeclaration & { webkitAppearance?: string }
      expect(select.appearance || select.webkitAppearance, 'select appearance').toBe('none')
      for (const id of ['setup-wizard-recheck', 'setup-wizard-finish']) {
        const minWidth = Number.parseFloat(getComputedStyle(screen.getByTestId(id)).minWidth)
        expect(minWidth >= 44, `${id}: min-width resolved to ${minWidth}`).toBe(true)
      }
    } finally {
      style.remove()
    }
  })
})
