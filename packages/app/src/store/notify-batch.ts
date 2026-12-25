/**
 * #9925 — defer a Zustand store's subscriber notifications while a batch runs.
 *
 * The connect burst replays every session's history one frame at a time, and
 * every frame calls `setState` once or more. Each call ran EVERY subscriber
 * (each mounted `useConnectionStore(selector)`, the persistence subscriber,
 * the notification hooks), so a 12 x 1,000 replay ran them tens of thousands of
 * times, and the subscribers that walk every session's messages made the burst
 * cost roughly the square of the message count.
 *
 * Inside `batch(fn)` the store's STATE is still updated on every `setState`
 * (every reader that calls `getState()` sees exactly what it saw before, so the
 * handlers cannot observe the batch), but listeners are not run. When the
 * outermost batch ends, each listener runs once with `(finalState,
 * stateWhenTheBatchStarted)`, and not at all if nothing changed. That is the
 * only observable difference: a listener no longer sees the intermediate
 * states between the first and last write of one batch. Every listener in this
 * app is level-triggered (it compares the current state with its own cache or
 * with `prev`), so the final state is all it needs.
 *
 * The batch must not span a yield to the event loop: React reads `getState()`
 * when it renders, and a render between two writes of one open batch would see
 * a state its subscription was never told about. The frame queue (frame-queue.ts)
 * opens and closes one batch per synchronous slice, so it never does.
 */
import type { StateCreator, StoreApi } from 'zustand';

type Listener<T> = (state: T, prevState: T) => void;

export interface NotifyBatcher {
  /** Run `fn` with listener notification deferred until the outermost batch returns. */
  batch<R>(fn: () => R): R;
  /** True while a batch is open. */
  isBatching(): boolean;
  /** Diagnostics for the #9925 benchmark: real state changes and listener rounds run. */
  readonly stats: { stateChanges: number; notifications: number };
  /** @internal wired by `withNotifyBatching`. */
  attach<T>(api: StoreApi<T>): void;
}

export function createNotifyBatcher(): NotifyBatcher {
  let depth = 0;
  const flushers: Array<() => void> = [];
  const stats = { stateChanges: 0, notifications: 0 };

  function flushAll(): void {
    for (const flush of flushers) flush();
  }

  return {
    stats,
    isBatching: () => depth > 0,
    batch<R>(fn: () => R): R {
      depth++;
      try {
        return fn();
      } finally {
        depth--;
        if (depth === 0) flushAll();
      }
    },
    attach<T>(api: StoreApi<T>): void {
      const listeners = new Set<Listener<T>>();
      let pending = false;
      let pendingPrev: T | undefined;
      // The ONE listener on the underlying store; it fans out to ours.
      api.subscribe((state, prevState) => {
        stats.stateChanges++;
        if (depth > 0) {
          if (!pending) {
            pending = true;
            pendingPrev = prevState;
          }
          return;
        }
        stats.notifications++;
        listeners.forEach((listener) => listener(state, prevState));
      });
      api.subscribe = (listener: Listener<T>) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      };
      flushers.push(() => {
        if (!pending) return;
        pending = false;
        const prev = pendingPrev as T;
        pendingPrev = undefined;
        const state = api.getState();
        if (Object.is(state, prev)) return;
        stats.notifications++;
        listeners.forEach((listener) => listener(state, prev));
      });
    },
  };
}

/**
 * Store middleware: route a store's subscriptions through `batcher`. Applied at
 * `create()` so the React hook (which subscribes through the same api object)
 * is covered too, not only `store.subscribe` callers.
 */
export function withNotifyBatching<T>(
  batcher: NotifyBatcher,
  creator: StateCreator<T, [], []>,
): StateCreator<T, [], []> {
  return (set, get, api) => {
    batcher.attach(api);
    return creator(set, get, api);
  };
}
