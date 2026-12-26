import * as messageHandler from '../../store/message-handler';
import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import {
  setEncryptionState,
  getEncryptionState,
} from '../../store/message-handler';
import {
  createKeyPair,
  deriveSharedKey,
  encrypt,
  DIRECTION_SERVER,
} from '../../utils/crypto';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function flushPromises(): Promise<void> {
  return new Promise((resolve) => jest.requireActual<typeof globalThis>('timers').setImmediate(resolve));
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
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  send: jest.Mock;
  close: jest.Mock;
}

const wsInstances: FakeSocket[] = [];
const originalFetch = global.fetch;
const OriginalWebSocket = global.WebSocket;

beforeEach(() => {
  jest.useFakeTimers();
  clearAllCallbacks();
  wsInstances.length = 0;
  useConnectionStore.setState({
    terminalBuffer: '',
    terminalRawBuffer: '',
    serverErrors: [],
    connectedClients: [],
    myClientId: null,
    primaryClientId: null,
    sessionStates: {},
    activeSessionId: null,
    socket: null,
    shutdownReason: null,
    restartEtaMs: null,
    restartingSince: null,
  });
  useConnectionLifecycleStore.setState({
    connectionPhase: 'disconnected',
    connectionError: null,
    connectionRetryCount: 0,
    wsUrl: null,
  });

  global.fetch = jest.fn().mockResolvedValue(mockResponse(200, { status: 'ok' }));
  // @ts-expect-error — mock WebSocket constructor
  global.WebSocket = class MockWebSocket implements FakeSocket {
    static OPEN = 1;
    url: string;
    readyState = 1;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    send = jest.fn();
    close = jest.fn();
    constructor(url: string) {
      this.url = url;
      wsInstances.push(this as unknown as FakeSocket);
    }
  };
});

afterEach(() => {
  setEncryptionState(null);
  useConnectionStore.getState().disconnect();
  global.fetch = originalFetch;
  global.WebSocket = OriginalWebSocket;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

/** Drive connect() to the point a mock socket exists with onmessage wired. */
async function connectAndGetSocket(): Promise<FakeSocket> {
  useConnectionStore.getState().connect('wss://example.com', 'tok', { silent: true });
  await flushPromises();
  const socket = wsInstances[0];
  if (!socket || !socket.onmessage) {
    throw new Error('mock socket onmessage was not wired');
  }
  return socket;
}

/** Install encryption state shared with a peer server key. */
function establishEncryption(): { serverShared: Uint8Array } {
  const clientKp = createKeyPair();
  const serverKp = createKeyPair();
  const clientShared = deriveSharedKey(serverKp.publicKey, clientKp.secretKey);
  const serverShared = deriveSharedKey(clientKp.publicKey, serverKp.secretKey);
  setEncryptionState({ sharedKey: clientShared, sendNonce: 0, recvNonce: 0 });
  return { serverShared };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const malformedFrames = ['null', '[]', '42', '"str"', '{}', '{"type":5}'];

describe('malformed socket frames (#9943)', () => {
  describe.each(['plaintext', 'plaintext after encryption', 'decrypted'])('%s', (mode) => {
    it.each(malformedFrames)('drops %s silently and handles the next valid frame', async (raw) => {
      const socket = await connectAndGetSocket();
      const peer = mode === 'plaintext' ? null : establishEncryption();
      const state = useConnectionStore.getState();
      const lifecycle = useConnectionLifecycleStore.getState();
      const dispatch = jest.spyOn(messageHandler, 'handleMessage');
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const envelope = (body: string, nonce: number) => JSON.stringify(
        encrypt(body, peer!.serverShared, nonce, DIRECTION_SERVER),
      );
      const invalid = mode === 'decrypted' ? envelope(raw, 0) : raw;
      expect(() => socket.onmessage!({ data: invalid })).not.toThrow();
      expect(useConnectionStore.getState()).toBe(state);
      expect(useConnectionLifecycleStore.getState()).toBe(lifecycle);
      expect(socket.close).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();

      const valid = JSON.stringify({ type: 'server_error', message: 'following valid frame' });
      const nonce = mode === 'decrypted' ? 1 : 0;
      socket.onmessage!({ data: peer ? envelope(valid, nonce) : valid });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(useConnectionStore.getState().serverErrors.map((e) => e.message)).toEqual(['following valid frame']);
      if (peer) expect(getEncryptionState()?.recvNonce).toBe(nonce + 1);
    });
  });
});
