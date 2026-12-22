import React from 'react';
import { act } from 'react';
import renderer from 'react-test-renderer';
import { StyleSheet } from 'react-native';
import { CreateSessionModal } from '../CreateSessionModal';
import { useConnectionStore } from '../../store/connection';
import { DEFAULT_PROVIDER } from '@chroxy/protocol';
import { getProviderLabel } from '../../constants/providers';

jest.mock('../../store/connection', () => ({
  useConnectionStore: jest.fn(),
}));

jest.mock('../FolderBrowser', () => ({
  FolderBrowser: () => null,
}));

const mockUseConnectionStore = useConnectionStore as unknown as jest.Mock;

const mockFetchProviders = jest.fn();
const mockCreateSession = jest.fn();

function setupStore(availableProviders: any[] = []) {
  mockUseConnectionStore.mockImplementation((selector: any) => {
    const state = {
      availableProviders,
      fetchProviders: mockFetchProviders,
      createSession: mockCreateSession,
      sessions: [],
    };
    return selector(state);
  });
}

/** Returns a setter that re-wires the mock to a new providers list. */
function setupDynamicStore(initialProviders: any[] = []) {
  let providers = initialProviders;
  const set = (next: any[]) => {
    providers = next;
  };
  mockUseConnectionStore.mockImplementation((selector: any) => {
    const state = {
      get availableProviders() { return providers; },
      fetchProviders: mockFetchProviders,
      createSession: mockCreateSession,
      sessions: [],
    };
    return selector(state);
  });
  return set;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('CreateSessionModal provider loading state', () => {
  it('shows "Loading providers…" immediately after modal opens', () => {
    setupStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    const json = JSON.stringify(component!.toJSON());
    expect(json).toContain('Loading providers');
  });

  it('hides loading hint after 5s timeout when server never responds', () => {
    setupStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    // Before timeout: still loading
    const jsonBefore = JSON.stringify(component!.toJSON());
    expect(jsonBefore).toContain('Loading providers');

    // Advance past the 5-second timeout
    act(() => {
      jest.advanceTimersByTime(5001);
    });

    const jsonAfter = JSON.stringify(component!.toJSON());
    expect(jsonAfter).not.toContain('Loading providers');
    // Should show the empty-state message instead
    expect(jsonAfter).toContain('No additional providers available');
  });

  it('shows providers immediately when server responds before timeout', () => {
    setupStore([{ name: 'bedrock' }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    const json = JSON.stringify(component!.toJSON());
    expect(json).not.toContain('Loading providers');
    // 'bedrock' is not a labelled provider, falls back to raw name
    expect(json).toContain('bedrock');
  });

  it('clears loading hint when providers arrive before the 5s timeout', () => {
    const setProviders = setupDynamicStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    // Modal opens → loading hint shown, timeout pending
    let json = JSON.stringify(component!.toJSON());
    expect(json).toContain('Loading providers');

    // Server responds before timeout — update store and re-render
    act(() => {
      setProviders([{ name: 'bedrock' }]);
      component.update(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    json = JSON.stringify(component!.toJSON());
    expect(json).not.toContain('Loading providers');
    expect(json).toContain('bedrock');

    // Advancing past the timeout must NOT flip the UI back to the error state
    act(() => {
      jest.advanceTimersByTime(5001);
    });

    json = JSON.stringify(component!.toJSON());
    expect(json).not.toContain('No additional providers available');
    expect(json).toContain('bedrock');
  });

  it('resets loading state when modal is reopened', () => {
    setupStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    // Advance past timeout
    act(() => {
      jest.advanceTimersByTime(5001);
    });

    let json = JSON.stringify(component!.toJSON());
    expect(json).not.toContain('Loading providers');

    // Close and re-open modal — loading state should reset
    act(() => {
      component.update(<CreateSessionModal visible={false} onClose={jest.fn()} />);
    });
    act(() => {
      component.update(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    json = JSON.stringify(component!.toJSON());
    expect(json).toContain('Loading providers');
  });

  it('shows "No additional providers available" after timeout with retry button', () => {
    setupStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    act(() => {
      jest.advanceTimersByTime(5001);
    });

    const retryButton = component!.root.findByProps({ accessibilityLabel: 'Retry loading providers' });
    expect(retryButton).toBeTruthy();
  });

  it('retry button calls fetchProviders and resets loading state', () => {
    setupStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    act(() => {
      jest.advanceTimersByTime(5001);
    });

    const retryButton = component!.root.findByProps({ accessibilityLabel: 'Retry loading providers' });

    act(() => {
      retryButton.props.onPress();
    });

    expect(mockFetchProviders).toHaveBeenCalledTimes(2); // once on open, once on retry
    // After retry, loading hint should be shown again
    const json = JSON.stringify(component!.toJSON());
    expect(json).toContain('Loading providers');
  });

  it('resets providersTimedOut when providers arrive after the timeout fires', () => {
    const setProviders = setupDynamicStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    // Let the 5-second timeout fire → timed-out state shown
    act(() => {
      jest.advanceTimersByTime(5001);
    });

    let json = JSON.stringify(component!.toJSON());
    expect(json).toContain('No additional providers available');
    expect(json).not.toContain('Loading providers');

    // Providers arrive late — update the store and re-render
    act(() => {
      setProviders([{ name: 'bedrock' }]);
      component.update(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    json = JSON.stringify(component!.toJSON());
    // Timed-out state must be gone; provider chip must be visible
    expect(json).not.toContain('No additional providers available');
    expect(json).not.toContain('Loading providers');
    expect(json).toContain('bedrock');
  });

  it('Default chip always renders regardless of provider load state', () => {
    setupStore([]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(
        <CreateSessionModal visible onClose={jest.fn()} />
      );
    });

    // Default chip visible immediately
    let defaultChip = component!.root.findByProps({ accessibilityLabel: 'Provider: Default' });
    expect(defaultChip).toBeTruthy();

    // Default chip still visible after timeout
    act(() => {
      jest.advanceTimersByTime(5001);
    });

    defaultChip = component!.root.findByProps({ accessibilityLabel: 'Provider: Default' });
    expect(defaultChip).toBeTruthy();
  });
});

describe('CreateSessionModal agent connections', () => {
  const providers = [
    {
      name: 'claude-tui',
      auth: { ready: true },
      connections: [{
        version: 1,
        id: 'claude-native',
        label: 'C',
        provider: 'claude',
        runtime: { id: 'claude-tui', version: null },
        accountRef: null,
        authentication: { requested: 'native', observed: 'unknown' },
        entitlement: { route: 'subscription', status: 'unknown' },
        model: { requested: null, resolved: null },
        execution: { host: 'daemon', inference: 'remote' },
        readiness: { state: 'unknown', reasonCode: 'NATIVE_AUTH_UNVERIFIED', message: 'Checked on start', recoveryAction: null },
        provenance: { source: 'configured', observedAt: '2026-09-13T00:00:00.000Z', expiresAt: null },
      }],
    },
    { name: 'codex', auth: { ready: true } },
  ];

  it('sends NO name when the user typed none, so the daemon names the session', () => {
    setupStore(providers);
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });
    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockCreateSession.mock.calls[0][0].name).toBeUndefined();
    expect(mockCreateSession.mock.calls[0][0].nameExplicit).toBeUndefined();
  });

  it('whitespace-only is the same as nothing typed; a typed name is sent trimmed', () => {
    setupStore(providers);
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });
    act(() => {
      component!.root.findByProps({ testID: 'session-name-input' }).props.onChangeText('   ');
    });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });
    expect(mockCreateSession.mock.calls[0][0].name).toBeUndefined();
    mockCreateSession.mockClear();
    act(() => {
      component!.root.findByProps({ testID: 'session-name-input' }).props.onChangeText('  My notes ');
    });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });
    expect(mockCreateSession.mock.calls[0][0].name).toBe('My notes');
    expect(mockCreateSession.mock.calls[0][0].nameExplicit).toBe(true);
  });

  it('Default submits neither provider nor connection when the daemon default is unknown', () => {
    setupStore(providers);
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    expect(component!.root.findAllByProps({ testID: 'agent-connection-field' })).toHaveLength(0);
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockCreateSession.mock.calls[0][0].provider).toBeUndefined();
    expect(mockCreateSession.mock.calls[0][0].connectionId).toBeUndefined();
  });

  it('keeps the chosen API-key connection, and its billing line, when the provider list refreshes (#9747)', () => {
    const base = providers[0].connections![0];
    const sdkProviders = () => [{
      name: 'claude-sdk',
      // No login on the host: the stored key alone must be enough to pick the provider.
      auth: { ready: false, detail: 'Not configured' },
      connections: [
        { ...base, id: 'legacy:claude-sdk', provenance: { ...base.provenance, source: 'legacy' } },
        { ...base, id: 'claude-sdk-api-key', entitlement: { route: 'api', status: 'available' }, readiness: { ...base.readiness, state: 'ready' } },
      ],
    }];
    setupStore(sdkProviders());
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });
    const chip = (id: string) => component!.root.findByProps({ testID: `agent-connection-chip-${id}` });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: `Provider: ${getProviderLabel('claude-sdk')}` }).props.onPress();
    });
    expect(chip('legacy:claude-sdk').props.accessibilityState.selected).toBe(true);
    act(() => { chip('claude-sdk-api-key').props.onPress(); });
    setupStore(sdkProviders());
    act(() => { component!.update(<CreateSessionModal visible onClose={jest.fn()} />); });
    expect(chip('claude-sdk-api-key').props.accessibilityState.selected).toBe(true);
    // The list empties while the socket reconnects: the choice stays, Create waits.
    setupStore([]);
    act(() => { component!.update(<CreateSessionModal visible onClose={jest.fn()} />); });
    act(() => { component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress(); });
    expect(mockCreateSession).not.toHaveBeenCalled();
    setupStore(sdkProviders());
    act(() => { component!.update(<CreateSessionModal visible onClose={jest.fn()} />); });
    expect(chip('claude-sdk-api-key').props.accessibilityState.selected).toBe(true);
    expect(component!.root.findAll((n) => /not to a subscription/.test(n.props.accessibilityLabel ?? '')).length).toBeGreaterThan(0);
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });
    expect(mockCreateSession.mock.calls[0][0].connectionId).toBe('claude-sdk-api-key');
  });

  it('gives a one-character connection chip a 48dp minimum width', () => {
    setupStore(providers);
    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Provider: Claude Code (TUI)' }).props.onPress();
    });

    const chip = component!.root.findByProps({ testID: 'agent-connection-chip-claude-native' });
    expect(StyleSheet.flatten(chip.props.style).minWidth).toBeGreaterThanOrEqual(48);
  });
});

describe('CreateSessionModal — #6312/#6352 provider capability-limitation note', () => {
  it('surfaces a limitation note when the default provider reports reduced capabilities', () => {
    // The empty Default chip resolves to DEFAULT_PROVIDER (claude-sdk since
    // #8266); seed it with degraded caps (claude-tui's shape) so the note is
    // proven to follow whatever the default provider reports.
    setupStore([
      { name: DEFAULT_PROVIDER, capabilities: { planMode: false, streaming: false, modelSwitch: false }, auth: { ready: true } },
    ]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    const note = component!.root.findByProps({ testID: 'provider-limitation-note' });
    expect(JSON.stringify(note.props.children)).toContain("doesn't support");
  });

  it('shows no limitation note for a fully-capable provider', () => {
    setupStore([
      { name: DEFAULT_PROVIDER, capabilities: { planMode: true, streaming: true, modelSwitch: true }, auth: { ready: true } },
    ]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    expect(component!.root.findAllByProps({ testID: 'provider-limitation-note' })).toHaveLength(0);
  });
});

describe('CreateSessionModal — #6689/#6903 codex sandbox selector', () => {
  it('does NOT render the sandbox selector until codex is selected', () => {
    setupStore([{ name: 'codex', auth: { ready: true } }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    // Default provider chip ('') is active on open — selector hidden.
    expect(component!.root.findAllByProps({ testID: 'codex-sandbox-field' })).toHaveLength(0);
  });

  it('renders the sandbox selector after selecting the codex provider, including a Default chip', () => {
    setupStore([{ name: 'codex', auth: { ready: true } }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Provider: Codex (CLI)' }).props.onPress();
    });

    expect(component!.root.findByProps({ testID: 'codex-sandbox-field' })).toBeTruthy();
    // Default chip plus all three mode chips are present.
    expect(component!.root.findByProps({ testID: 'codex-sandbox-chip-default' })).toBeTruthy();
    expect(component!.root.findByProps({ testID: 'codex-sandbox-chip-read-only' })).toBeTruthy();
    expect(component!.root.findByProps({ testID: 'codex-sandbox-chip-workspace-write' })).toBeTruthy();
    expect(component!.root.findByProps({ testID: 'codex-sandbox-chip-danger-full-access' })).toBeTruthy();
  });

  it('defaults to the "Default" chip on fresh open, selected via accessibilityState', () => {
    setupStore([{ name: 'codex', auth: { ready: true } }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Provider: Codex (CLI)' }).props.onPress();
    });

    const defaultChip = component!.root.findByProps({ testID: 'codex-sandbox-chip-default' });
    expect(defaultChip.props.accessibilityState).toMatchObject({ selected: true });
  });

  it('omits codexSandbox by default so the daemon env floor is honored (#6903)', () => {
    setupStore([{ name: 'codex', auth: { ready: true } }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Provider: Codex (CLI)' }).props.onPress();
    });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockCreateSession.mock.calls[0][0].provider).toBe('codex');
    expect(mockCreateSession.mock.calls[0][0].codexSandbox).toBeUndefined();
  });

  it('forwards the chosen sandbox mode when a chip is tapped', () => {
    setupStore([{ name: 'codex', auth: { ready: true } }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Provider: Codex (CLI)' }).props.onPress();
    });
    act(() => {
      component!.root.findByProps({ testID: 'codex-sandbox-chip-read-only' }).props.onPress();
    });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockCreateSession.mock.calls[0][0]).toMatchObject({
      provider: 'codex',
      codexSandbox: 'read-only',
    });
  });

  it('omits codexSandbox again when the Default chip is re-selected (#6903)', () => {
    setupStore([{ name: 'codex', auth: { ready: true } }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Provider: Codex (CLI)' }).props.onPress();
    });
    act(() => {
      component!.root.findByProps({ testID: 'codex-sandbox-chip-read-only' }).props.onPress();
    });
    act(() => {
      component!.root.findByProps({ testID: 'codex-sandbox-chip-default' }).props.onPress();
    });
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockCreateSession.mock.calls[0][0].provider).toBe('codex');
    expect(mockCreateSession.mock.calls[0][0].codexSandbox).toBeUndefined();
  });

  it('does NOT forward codexSandbox for a non-codex provider', () => {
    setupStore([{ name: 'codex', auth: { ready: true } }]);

    let component: renderer.ReactTestRenderer;
    act(() => {
      component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />);
    });

    // Leave the Default provider chip selected (resolves to a non-codex provider).
    act(() => {
      component!.root.findByProps({ accessibilityLabel: 'Create session' }).props.onPress();
    });

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockCreateSession.mock.calls[0][0].codexSandbox).toBeUndefined();
  });
});
