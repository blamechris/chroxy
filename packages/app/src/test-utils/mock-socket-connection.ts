/**
 * #9925 — drive the REAL connection store over a mock WebSocket, with the
 * incoming-frame queue's clock and scheduler injected so a test decides when a
 * "macrotask" (the queue's continuation) runs. Same mock socket shape as
 * connection-stale-socket.test.ts / connection-replay-teardown.test.ts.
 *
 * Callers must `jest.mock('expo-secure-store', …)` and the persistence module
 * themselves (jest.mock is hoisted per test file) and use fake timers.
 */
import type { FrameQueueTiming } from '../store/frame-queue';

export interface FakeSocket {
  url: string;
  readyState: number;
  onopen: (() => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  send: jest.Mock;
  close: jest.Mock;
}

export function installMockWebSocket(): { instances: FakeSocket[]; restore: () => void } {
  const instances: FakeSocket[] = [];
  const Original = global.WebSocket;
  // @ts-expect-error — mock WebSocket constructor
  global.WebSocket = class MockWebSocket {
    static OPEN = 1;
    url: string;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    send = jest.fn();
    close = jest.fn();
    constructor(url: string) {
      this.url = url;
      instances.push(this as unknown as FakeSocket);
    }
  };
  return { instances, restore: () => { global.WebSocket = Original; } };
}

export function flushPromises(): Promise<void> {
  return new Promise((resolve) =>
    jest.requireActual<typeof globalThis>('timers').setImmediate(resolve),
  );
}

export function mockHealthyFetch(): void {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ status: 'ok' }),
    text: () => Promise.resolve('{"status":"ok"}'),
  } as unknown as Response);
}

/**
 * A manual scheduler for the frame queue: `schedule` records the continuation
 * instead of arming a timer, and `runNext()` runs the oldest one, standing in
 * for "the event loop got to the next macrotask".
 */
export interface ManualTiming {
  timing: FrameQueueTiming;
  tasks: Array<() => void>;
  runNext(): boolean;
  runAll(limit?: number): number;
}

export function manualTiming(now: () => number, budgetMs: number): ManualTiming {
  const tasks: Array<() => void> = [];
  const timing: FrameQueueTiming = {
    now,
    budgetMs,
    schedule(cb) {
      tasks.push(cb);
      return () => {
        const i = tasks.indexOf(cb);
        if (i >= 0) tasks.splice(i, 1);
      };
    },
  };
  return {
    timing,
    tasks,
    runNext() {
      const t = tasks.shift();
      if (!t) return false;
      t();
      return true;
    },
    runAll(limit = 1_000_000) {
      let n = 0;
      while (tasks.length > 0 && n < limit) {
        tasks.shift()!();
        n++;
      }
      return n;
    },
  };
}

export const frameData = (f: Record<string, unknown>): { data: string } => ({ data: JSON.stringify(f) });
