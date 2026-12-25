/**
 * #9925 — process incoming socket frames in bounded slices so input is not
 * starved during a burst.
 *
 * Before this, `socket.onmessage` decrypted and dispatched every frame
 * synchronously. React Native delivers socket messages and touches through the
 * same JS-thread queue, so a connect burst of thousands of frames put every tap,
 * haptic and the Disconnect button behind all of them.
 *
 * Now `onmessage` only appends the raw frame here. Frames are processed in
 * arrival order, strictly one after another, in slices: a slice keeps going
 * while it has used less than `budgetMs` of clock time, then stops and leaves
 * the rest for a scheduled continuation (a macrotask, so whatever the platform
 * queued meanwhile, touches included, runs first). Each slice runs inside one
 * notification batch (notify-batch.ts), so the store's subscribers run once per
 * slice instead of once per write.
 *
 * Guarantees:
 * - Order: one FIFO array and one consumer. A frame is never processed before
 *   an earlier one, across slices and across the scheduled continuation; a
 *   frame that arrives while a slice is running (or while frames are waiting)
 *   is appended behind them, never run ahead.
 * - No latency when idle: a frame that arrives while nothing is waiting and the
 *   current slice still has budget is processed synchronously, inside the
 *   `onmessage` call, exactly as before. Only a burst that has used its slice
 *   waits for the continuation.
 * - Generations: every frame belongs to the `FrameOwner` (one per socket) that
 *   enqueued it. `retire()` drops that owner's waiting frames and any that were
 *   still to come, so a closed, timed-out or replaced socket's backlog is never
 *   applied, in particular not to the connection that replaced it.
 * - Progress: a slice always processes at least one frame, so a frame slower
 *   than the budget cannot stall the queue.
 */

export interface FrameQueueTiming {
  /** Monotonic-ish clock in ms. */
  now(): number;
  /** Run `cb` on a later macrotask; returns a cancel function. */
  schedule(cb: () => void): () => void;
  /** Work per synchronous slice before yielding. */
  budgetMs: number;
}

export interface FrameOwner {
  readonly live: boolean;
  /** Drop every frame this owner queued, and ignore any it enqueues later. */
  retire(): void;
}

interface OwnerImpl extends FrameOwner {
  live: boolean;
  process(data: unknown): void;
}

interface QueuedFrame {
  owner: OwnerImpl;
  data: unknown;
}

export interface FrameQueue {
  /** One owner per socket. `process` handles one frame of that socket. */
  createOwner(process: (data: unknown) => void): FrameOwner;
  enqueue(owner: FrameOwner, data: unknown): void;
  /** Drop every waiting frame and cancel the continuation (user disconnect). */
  reset(): void;
  /** Frames waiting (including retired ones not yet compacted). */
  readonly pending: number;
  /** Diagnostics for the #9925 benchmark. */
  readonly stats: { slices: number; framesProcessed: number; framesDropped: number; yields: number };
}

export interface FrameQueueOptions {
  timing: () => FrameQueueTiming;
  /** Wraps one slice; the app passes the connection store's notification batch. */
  batch: <R>(fn: () => R) => R;
}

export function createFrameQueue(opts: FrameQueueOptions): FrameQueue {
  let items: QueuedFrame[] = [];
  let head = 0;
  let running = false;
  // Start of the current slice; null when no slice is open. A slice opens when
  // a frame is processed with none open, and closes when its continuation runs.
  let sliceStart: number | null = null;
  let cancelContinuation: (() => void) | null = null;
  const stats = { slices: 0, framesProcessed: 0, framesDropped: 0, yields: 0 };

  const waiting = (): number => items.length - head;

  function compact(): void {
    if (head === 0) return;
    if (head >= items.length) {
      items = [];
    } else {
      items = items.slice(head);
    }
    head = 0;
  }

  function sliceExhausted(t: FrameQueueTiming): boolean {
    return sliceStart !== null && t.now() - sliceStart >= t.budgetMs;
  }

  function continuation(): void {
    cancelContinuation = null;
    sliceStart = null;
    if (waiting() > 0 && !running) run();
  }

  function openSlice(t: FrameQueueTiming): void {
    sliceStart = t.now();
    stats.slices++;
    // The continuation both closes the slice and drains what is left. It is
    // armed for every slice, not only a full one: closing the slice is how a
    // frame that arrives on a LATER macrotask gets a fresh budget.
    cancelContinuation = t.schedule(continuation);
  }

  function run(): void {
    const t = opts.timing();
    if (sliceStart === null) openSlice(t);
    running = true;
    try {
      opts.batch(() => {
        let processedInRun = 0;
        while (head < items.length) {
          // At least one frame per run: callers only start a run with budget
          // left, so this check can only stop a run that has made progress.
          if (processedInRun > 0 && sliceExhausted(t)) {
            stats.yields++;
            break;
          }
          const frame = items[head]!;
          // Advance BEFORE processing: a frame that throws is not retried.
          items[head] = undefined as unknown as QueuedFrame;
          head++;
          if (!frame.owner.live) {
            stats.framesDropped++;
            continue;
          }
          processedInRun++;
          stats.framesProcessed++;
          frame.owner.process(frame.data);
        }
      });
    } finally {
      running = false;
      compact();
    }
  }

  return {
    stats,
    get pending() {
      return waiting();
    },
    createOwner(process) {
      const owner: OwnerImpl = {
        live: true,
        process,
        retire() {
          if (!owner.live) return;
          owner.live = false;
          // Free the backlog now unless a slice is iterating the array (it
          // skips retired frames as it reaches them).
          if (running) return;
          const before = waiting();
          items = items.slice(head).filter((f) => f.owner !== owner);
          head = 0;
          stats.framesDropped += before - items.length;
        },
      };
      return owner;
    },
    enqueue(owner, data) {
      const o = owner as OwnerImpl;
      if (!o.live) {
        stats.framesDropped++;
        return;
      }
      items.push({ owner: o, data });
      // A running slice picks it up (in order) if budget allows.
      if (running) return;
      // Frames are already waiting for the continuation: queue behind them.
      if (waiting() > 1) return;
      const t = opts.timing();
      // This macrotask's slice is spent: wait for the continuation.
      if (sliceExhausted(t)) return;
      run();
    },
    reset() {
      const dropped = waiting();
      stats.framesDropped += dropped;
      items = [];
      head = 0;
      sliceStart = null;
      if (cancelContinuation) {
        const cancel = cancelContinuation;
        cancelContinuation = null;
        cancel();
      }
    },
  };
}
