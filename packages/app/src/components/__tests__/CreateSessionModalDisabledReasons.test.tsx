/** #9689 — New Session says, as text, why a provider chip, a connection chip or Create is disabled. */
import React, { act } from 'react';
import { StyleSheet } from 'react-native';
import renderer from 'react-test-renderer';
import { CONNECTION_MISSING_REASON } from '@chroxy/store-core';
import { CreateSessionModal } from '../CreateSessionModal';
import { useConnectionStore } from '../../store/connection';
import { handleMessage } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

jest.mock('../FolderBrowser', () => ({ FolderBrowser: () => null }));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('test-device')),
  setItemAsync: jest.fn(() => Promise.resolve()),
}));

function connection(id: string, label: string, state: string, message: string | null) {
  return {
    version: 1, id, label, provider: 'openai',
    runtime: { id: 'rt', version: null }, accountRef: null,
    authentication: { requested: 'native', observed: 'unknown' },
    entitlement: { route: 'subscription', status: 'unknown' },
    model: { requested: null, resolved: null },
    execution: { host: 'daemon', inference: 'remote' },
    readiness: { state, reasonCode: null, message, recoveryAction: null },
    provenance: { source: 'configured', observedAt: '2026-09-13T00:00:00.000Z', expiresAt: null },
  };
}

const ctx = createMockConnectionContext();
let component: renderer.ReactTestRenderer | undefined;
const byId = (id: string) => component!.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === id);
const textOf = (id: string) => {
  const host = byId(id)[0];
  return host ? [host.props.children].flat().join('') : null;
};
const press = (testID: string) => act(() => component!.root.findByProps({ testID }).props.onPress());

function mount(providers: any[]) {
  act(() => handleMessage({ type: 'provider_list', providers, slashCommands: [], agents: [] }, ctx));
  act(() => { component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />); });
}

beforeEach(() => {
  jest.useFakeTimers();
  useConnectionStore.getState().disconnect();
  useConnectionStore.setState({ sessions: [], activeSessionId: null, sessionStates: {} });
});
afterEach(() => {
  act(() => { component?.unmount(); });
  component = undefined;
  useConnectionStore.getState().disconnect();
});

const flat = (st: any) => StyleSheet.flatten(st) ?? {};
const cap = { planMode: true, streaming: true, modelSwitch: true };

describe('provider chip not ready (#9689)', () => {
  it('shows the daemon hint as text and ties it to the chip', () => {
    mount([{ name: 'codex', capabilities: cap, auth: { ready: false, source: 'none', envVar: null, envVars: [], hint: 'Run `codex login`', detail: '' } }]);
    expect(textOf('provider-unready-note-codex')).toBe('Codex (CLI): Run `codex login`');
    const chip = component!.root.findAll((n) => n.props?.accessibilityLabel?.startsWith('Provider: Codex'))[0];
    expect(chip.props.accessibilityLabel).toContain('Run `codex login`');
  });
  it('names the provider once in the chip label (#10055)', () => {
    mount([{ name: 'codex', capabilities: cap, auth: { ready: false, source: 'none', envVar: null, envVars: [], hint: 'Run `codex login`', detail: '' } }]);
    const chip = component!.root.findAll((n) => n.props?.accessibilityLabel?.startsWith('Provider: Codex'))[0];
    expect(chip.props.accessibilityLabel).toBe('Provider: Codex (CLI) (Run `codex login`)');
  });
  it('shows nothing for a ready provider', () => {
    mount([{ name: 'codex', capabilities: cap, auth: { ready: true, source: 'oauth', envVar: null, envVars: [], hint: '', detail: '' } }]);
    expect(byId('provider-unready-note-codex')).toHaveLength(0);
  });
});

describe('connection chips and Create (#9689)', () => {
  const providers = () => [{
    name: 'claude-sdk', capabilities: cap,
    connections: [
      connection('ok', 'Subscription', 'ready', null),
      connection('nokey', 'API key', 'blocked', 'No API key is set on the server.'),
      connection('nohost', 'Local', 'unsupported', null),
    ],
  }];
  const pickProvider = () => act(() => component!.root.findByProps({ accessibilityLabel: 'Provider: Claude Code (SDK)' }).props.onPress());

  it('lists why each blocked connection cannot be chosen; Create has no reason while a ready one is selected', () => {
    mount(providers());
    pickProvider();
    expect(textOf('connection-blocked-note-nokey')).toBe('API key: No API key is set on the server.');
    expect(textOf('connection-blocked-note-nohost')).toBe('Local: Not supported on this host.');
    expect(byId('create-disabled-reason')).toHaveLength(0);
    const create = component!.root.findByProps({ accessibilityLabel: 'Create session' });
    expect(create.props.accessibilityState).toEqual({ disabled: false });
    expect(create.props.accessibilityHint).toBeUndefined();
    expect(flat(create.props.style).opacity).toBeUndefined();
  });

  it('separates the route line from the blocked-connection notes (#10055)', () => {
    mount(providers());
    pickProvider();
    press('agent-connection-chip-ok');
    const route = byId('agent-connection-route')[0];
    expect(route).toBeDefined();
    expect(flat(route.props.style).marginTop).toBeGreaterThan(0);
  });

  it('a connection still chosen but no longer offered disables Create and says so', () => {
    mount(providers());
    pickProvider();
    press('agent-connection-chip-ok');
    act(() => handleMessage({
      type: 'provider_list',
      providers: [{ name: 'claude-sdk', capabilities: cap, connections: [connection('other', 'Other', 'ready', null)] }],
      slashCommands: [], agents: [],
    }, ctx));
    expect(textOf('create-disabled-reason')).toBe(CONNECTION_MISSING_REASON);
    const create = component!.root.findByProps({ accessibilityLabel: 'Create session' });
    expect(create.props.accessibilityState).toEqual({ disabled: true });
    expect(flat(create.props.style)).toMatchObject({ opacity: 0.5 });
    expect(create.props.accessibilityHint).toBe(CONNECTION_MISSING_REASON);
  });

  it('a selected connection that turns blocked disables Create with the daemon message', () => {
    mount(providers());
    pickProvider();
    press('agent-connection-chip-ok');
    act(() => handleMessage({
      type: 'provider_list',
      providers: [{ name: 'claude-sdk', capabilities: cap, connections: [connection('ok', 'Subscription', 'blocked', 'Login expired.')] }],
      slashCommands: [], agents: [],
    }, ctx));
    expect(textOf('create-disabled-reason')).toBe('Login expired.');
  });
});
