/** #9658: the mobile connection hint must not repeat what the chip already says. */
import React, { act } from 'react';
import renderer from 'react-test-renderer';
import { CreateSessionModal } from '../CreateSessionModal';
import { useConnectionStore } from '../../store/connection';
import { handleMessage } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

jest.mock('../FolderBrowser', () => ({ FolderBrowser: () => null }));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('test-device')),
  setItemAsync: jest.fn(() => Promise.resolve()),
}));

function connection(id: string, label: string, requested: string, route: string, runtimeId = 'codex-cli-runtime') {
  return {
    version: 1, id, label, provider: 'openai',
    runtime: { id: runtimeId, version: null }, accountRef: null,
    authentication: { requested, observed: 'unknown' },
    entitlement: { route, status: 'unknown' },
    model: { requested: null, resolved: null },
    execution: { host: 'daemon', inference: 'remote' },
    readiness: { state: 'ready', reasonCode: null, message: null, recoveryAction: null },
    provenance: { source: 'configured', observedAt: '2026-09-13T00:00:00.000Z', expiresAt: null },
  };
}

const ctx = createMockConnectionContext();
let component: renderer.ReactTestRenderer | undefined;

function hint(id: string): string | null {
  act(() => component!.root.findByProps({ testID: `agent-connection-chip-${id}` }).props.onPress());
  const nodes = component!.root.findAllByProps({ testID: 'agent-connection-route' });
  return nodes.length ? [nodes[0].props.children].flat().join('') : null;
}

beforeEach(() => {
  jest.useFakeTimers();
  useConnectionStore.getState().disconnect();
  useConnectionStore.setState({ sessions: [], activeSessionId: null, sessionStates: {} });
  const providers = [{
    name: 'claude-sdk',
    capabilities: { planMode: true, streaming: true, modelSwitch: true },
    connections: [
      connection('sub', 'Codex — ChatGPT subscription', 'native', 'subscription'),
      connection('apiapi', 'Codex key', 'api', 'api'),
      connection('all', 'Native subscription', 'native', 'subscription'),
    ],
  }];
  act(() => handleMessage({ type: 'provider_list', providers, slashCommands: [], agents: [] }, ctx));
  act(() => { component = renderer.create(<CreateSessionModal visible onClose={jest.fn()} />); });
  act(() => component!.root.findByProps({ accessibilityLabel: 'Provider: Claude Code (SDK)' }).props.onPress());
});
afterEach(() => {
  act(() => { component?.unmount(); });
  component = undefined;
  useConnectionStore.getState().disconnect();
});

describe('connection hint', () => {
  it('does not repeat a billing term the label already contains, nor show the runtime id', () => {
    expect(hint('sub')).toBe('native');
  });
  it('shows a term once when login and billing are the same word', () => {
    expect(hint('apiapi')).toBe('api');
  });
  it('is omitted when the label already says everything', () => {
    expect(hint('all')).toBeNull();
  });
});
