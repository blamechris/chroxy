/**
 * #9542 - the outside-session survey (`externalSessionsSnapshot`) is
 * per-connection/host state: a transport drop or a connect to another host must
 * not leave the previous host's rows (e.g. a stale "Waiting") on screen.
 * Harness mirrors connection-replay-teardown.test.ts.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('dev-id-123')),
  setItemAsync: jest.fn(() => Promise.resolve()),
}));

import * as SecureStore from 'expo-secure-store';
import { resetReplayReconcile } from '@chroxy/store-core';
import { useConnectionStore, __resetDeviceIdCacheForTests } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { resetReconnectAttempt } from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';

function flushPromises(): Promise<void> {
  return new Promise((resolve) =>
    jest.requireActual<typeof globalThis>('timers').setImmediate(resolve),
  );
}

function mockResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body ?? {}),
    text: () => Promise.resolve(JSON.stringify(body ?? {})),
  } as unknown as Response;
}

interface FakeSocket {
  url: string;
  readyState: number;
  onopen: (() => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onmessage: ((event: unknown) => void) | null;
  send: jest.Mock;
  close: jest.Mock;
}

function installMockWebSocket(): FakeSocket[] {
  const instances: FakeSocket[] = [];
  // @ts-expect-error — mock WebSocket constructor
  global.WebSocket = class MockWebSocket {
    static OPEN = 1;
    url: string;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    onmessage: ((event: unknown) => void) | null = null;
    send = jest.fn();
    close = jest.fn();
    constructor(url: string) {
      this.url = url;
      instances.push(this as unknown as FakeSocket);
    }
  };
  return instances;
}

const originalFetch = global.fetch;
const originalWebSocket = global.WebSocket;

beforeEach(() => {
  jest.useFakeTimers();
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  resetReplayReconcile({ clearCursors: true });
  (SecureStore.getItemAsync as jest.Mock).mockReset();
  (SecureStore.getItemAsync as jest.Mock).mockResolvedValue('dev-id-123');
  (SecureStore.setItemAsync as jest.Mock).mockResolvedValue(undefined);
  useConnectionStore.setState({ sessionStates: {}, activeSessionId: null, socket: null });
  useConnectionLifecycleStore.setState({
    connectionPhase: 'disconnected',
    connectionError: null,
    connectionRetryCount: 0,
    wsUrl: null,
  });
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  resetReplayReconcile({ clearCursors: true });
  global.fetch = originalFetch;
  global.WebSocket = originalWebSocket;
  jest.useRealTimers();
});

/** Open a connection and return the freshly constructed (current-attempt) socket. */
async function openConnectedSocket(): Promise<FakeSocket> {
  global.fetch = jest.fn().mockResolvedValue(mockResponse(200, { status: 'ok' }));
  const instances = installMockWebSocket();
  useConnectionStore.getState().connect('wss://tunnel.example.com', 'tok', { silent: true });
  await flushPromises();
  useConnectionLifecycleStore.setState({ connectionPhase: 'connected' });
  return instances[instances.length - 1]!;
}


const SNAP = {
  type: 'external_sessions_snapshot' as const,
  generatedAt: '2026-12-04T10:00:00.000Z',
  sessions: [{
    source: 'claude-hooks', sessionId: 'x1', name: 'proj', project: null, cwd: null,
    status: 'waiting' as const, subagents: 0, lastActivityTs: 1,
  }],
};

describe('outside-session survey is cleared per connection (#9542)', () => {
  it('socket.onclose (transport drop) clears it', async () => {
    const socket = await openConnectedSocket();
    useConnectionStore.setState({ externalSessionsSnapshot: SNAP });
    socket.onclose?.({ code: 1006 });
    expect(useConnectionStore.getState().externalSessionsSnapshot).toBeNull();
  });

  it('connecting to a different host starts empty', async () => {
    await openConnectedSocket();
    useConnectionStore.setState({ externalSessionsSnapshot: SNAP });
    useConnectionStore.getState().connect('wss://other-host.example.com', 'tok2', { silent: true });
    expect(useConnectionStore.getState().externalSessionsSnapshot).toBeNull();
  });
});
