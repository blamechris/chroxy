/**
 * CreateSessionModal billing-copy tests (#5630/#5629).
 *
 * The provider-billing hint prefers the live server `auth.detail` (which is
 * itself era-gated server-side). The STATIC fallback — shown when a provider
 * has no live auth.detail yet — is also era-gated CLIENT-side here, so we
 * assert both eras by mocking the system clock (the fallback reads Date.now()).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { fireEvent, render, screen, cleanup } from '@testing-library/react'
import type { ProviderInfo } from '../store/types'

vi.mock('../hooks/usePathAutocomplete', () => ({
  usePathAutocomplete: () => ({ suggestions: [] }),
}))

const baseCaps = {
  permissions: true,
  inProcessPermissions: false,
  modelSwitch: true,
  permissionModeSwitch: true,
  planMode: true,
  resume: true,
  terminal: false,
}

// A ready provider with NO auth.detail so the static (era-gated) fallback is
// what renders. claude-cli is the canonical era-flipping provider.
const CLAUDE_CLI_NO_DETAIL: ProviderInfo = {
  name: 'claude-cli',
  capabilities: { ...baseCaps },
}

// A provider that DOES carry a live server detail — primacy check.
const CLAUDE_CLI_WITH_DETAIL: ProviderInfo = {
  name: 'claude-cli',
  capabilities: { ...baseCaps },
  auth: {
    ready: true,
    source: 'oauth',
    envVar: null,
    envVars: [],
    hint: '',
    detail: 'SERVER-DRIVEN DETAIL WINS',
    billingClass: 'programmatic-credit',
  },
}

function buildState(defaultProvider: string, providers: ProviderInfo[]) {
  return {
    defaultProvider,
    defaultModel: '',
    modelsByProvider: {},
    availableProviders: providers,
    permissionModesByProvider: {},
    environments: [],
    requestDirectoryListing: () => {},
    setDirectoryListingCallback: () => {},
    defaultCwd: null,
  }
}

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector((globalThis as unknown as { __TEST_STATE__: Record<string, unknown> }).__TEST_STATE__),
}))

import { CreateSessionModal } from './CreateSessionModal'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  delete (globalThis as unknown as { __TEST_STATE__?: Record<string, unknown> }).__TEST_STATE__
})

function renderWithState(defaultProvider: string, providers: ProviderInfo[]) {
  ;(globalThis as unknown as { __TEST_STATE__: Record<string, unknown> }).__TEST_STATE__ =
    buildState(defaultProvider, providers)
  return render(
    <CreateSessionModal
      open={true}
      onClose={vi.fn()}
      onCreate={vi.fn()}
      initialCwd=""
      knownCwds={[]}
      existingNames={[]}
    />,
  )
}

describe('CreateSessionModal billing copy — static fallback (#5629, #7333)', () => {
  // #7333: the client-side date mirror is gone. The server gates the era on an
  // operator flag now (the announced 2026-06-15 regime was paused and never
  // shipped), and a client cannot observe that flag — so any date arithmetic
  // here would be wrong by construction, not merely at risk of drifting.
  // The static fallback states the billing actually in force; the live
  // server-driven detail, which does know the flag, still takes precedence.

  it('shows the subscription fallback regardless of the date', () => {
    // Including dates past the announced cutover, which is precisely where the
    // old mirror started claiming a metered credit pool that does not exist.
    for (const when of ['2026-06-14T12:00:00Z', '2026-06-15T00:00:00Z', '2027-01-01T00:00:00Z']) {
      vi.useFakeTimers()
      vi.setSystemTime(new Date(when))
      renderWithState('claude-cli', [CLAUDE_CLI_NO_DETAIL])
      const hint = screen.getByTestId('provider-billing-hint')
      expect(hint.textContent ?? '', `at ${when}`).toMatch(/subscription/i)
      expect(hint.textContent ?? '', `at ${when}`).not.toMatch(/programmatic credit pool/i)
      expect(hint.getAttribute('data-source')).toBe('static')
      cleanup()
      vi.useRealTimers()
    }
  })

  it('prefers the live server detail over the static fallback', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-15T00:00:00Z'))
    renderWithState('claude-cli', [CLAUDE_CLI_WITH_DETAIL])
    const hint = screen.getByTestId('provider-billing-hint')
    expect(hint.textContent).toBe('SERVER-DRIVEN DETAIL WINS')
    expect(hint.getAttribute('data-source')).toBe('oauth')
  })
})

describe('CreateSessionModal claude-sdk billing choice (#9747)', () => {
  const connection = (id: string, label: string, route: 'subscription' | 'api', source: 'legacy' | 'configured') => ({
    version: 1 as const,
    id,
    label,
    provider: 'claude',
    runtime: { id: 'claude-sdk', version: null },
    accountRef: null,
    authentication: { requested: route === 'api' ? 'api' as const : 'native' as const, observed: 'unknown' as const },
    entitlement: { route, status: 'unknown' as const },
    model: { requested: null, resolved: null },
    execution: { host: 'daemon' as const, inference: 'remote' as const },
    readiness: { state: 'ready' as const, reasonCode: null, message: 'ok', recoveryAction: null },
    provenance: { source, observedAt: '2026-12-17T00:00:00.000Z', expiresAt: null },
  })
  const CLAUDE_SDK: ProviderInfo = {
    name: 'claude-sdk',
    capabilities: { ...baseCaps },
    auth: { ready: true, source: 'oauth', envVar: null, envVars: [], hint: '', detail: 'Claude subscription (OAuth)', billingClass: 'subscription' },
    connections: [
      connection('legacy:claude-sdk', 'Claude subscription (default)', 'subscription', 'legacy'),
      connection('claude-sdk-api-key', 'Anthropic API key (stored)', 'api', 'configured'),
    ],
  }

  it('starts on the host login, and the billing line follows the chosen connection', () => {
    renderWithState('claude-sdk', [CLAUDE_SDK])
    const select = screen.getByLabelText('Connection') as HTMLSelectElement
    expect(select.value).toBe('legacy:claude-sdk')
    expect(screen.getByTestId('provider-billing-hint').textContent).toBe('Claude subscription (OAuth)')
    fireEvent.change(select, { target: { value: 'claude-sdk-api-key' } })
    expect(screen.getByTestId('provider-billing-hint').textContent).toMatch(/API key, not to a subscription/)
  })

  it('keeps the chosen connection while the provider list is empty, and blocks Create until it is back', () => {
    const { rerender } = renderWithState('claude-sdk', [CLAUDE_SDK])
    const relist = (providers: ProviderInfo[]) => {
      ;(globalThis as unknown as { __TEST_STATE__: Record<string, unknown> }).__TEST_STATE__ = buildState('claude-sdk', providers)
      rerender(<CreateSessionModal open={true} onClose={vi.fn()} onCreate={vi.fn()} initialCwd="" knownCwds={[]} existingNames={[]} />)
    }
    const select = () => screen.getByLabelText('Connection') as HTMLSelectElement
    const create = () => screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement
    fireEvent.change(select(), { target: { value: 'claude-sdk-api-key' } })
    expect(create().disabled).toBe(false)
    relist([])
    expect(create().disabled).toBe(true)
    relist([CLAUDE_SDK])
    expect(select().value).toBe('claude-sdk-api-key')
    expect(create().disabled).toBe(false)
    // Back without the choice: it is named as gone, never replaced silently.
    relist([{ ...CLAUDE_SDK, connections: CLAUDE_SDK.connections!.slice(0, 1) }])
    expect(select().selectedOptions[0]!.textContent).toMatch(/No longer available/)
    expect(create().disabled).toBe(true)
  })

  it('does not call the provider unavailable on a host with no login when the stored key is ready', () => {
    const noLogin = (apiState: 'ready' | 'blocked'): ProviderInfo => ({
      ...CLAUDE_SDK,
      auth: { ...CLAUDE_SDK.auth!, ready: false },
      connections: CLAUDE_SDK.connections!.map((c, i) => ({ ...c, readiness: { ...c.readiness, state: i === 0 ? 'blocked' as const : apiState } })),
    })
    const label = () => (screen.getByLabelText('Select provider') as HTMLSelectElement).selectedOptions[0]!.textContent
    renderWithState('claude-sdk', [noLogin('ready')])
    expect(label()).not.toMatch(/unavailable/)
    cleanup()
    renderWithState('claude-sdk', [noLogin('blocked')])
    expect(label()).toMatch(/unavailable/)
  })
})
