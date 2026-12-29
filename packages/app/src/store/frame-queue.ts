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
 * - No latency when idle: a frame that arrives while nothing is waiting is
 *   processed synchronously, inside the `onmessage` call, unless the current
 *   slice has already used `budgetMs`. A slice stays open until its scheduled
 *   continuation runs, so a frame that arrives on the SAME macrotask as a slice
 *   that spent its budget (or a few ms later, before the continuation got its
 *   turn) waits for that continuation even with nothing else queued. Frames
 *   behind waiting ones always wait (see Order).
 * - Generations: every frame belongs to the `FrameOwner` (one per socket) that
 *   enqueued it. `retire()` drops that owner's waiting frames and any that were
 *   still to come, so a timed-out, replaced or user-disconnected socket's
 *   backlog is never applied, in particular not to the connection that
 *   replaced it.
 * - Drain: `drain()` is the other way an owner ends. It processes that owner's
 *   waiting frames in order, then ignores any it enqueues later. The socket's
 *   close/error handlers use it so a frame the socket delivered before it closed
 *   is applied before the close teardown, as it was when frames were processed
 *   inline. A small backlog is applied at once, in one batch. A backlog that
 *   outlasts the slice budget is applied in slices that yield exactly like the
 *   live path (one notification batch per slice), so a close in the middle of a
 *   burst cannot hold the JS thread for the whole backlog; the caller's teardown
 *   is its `onSettled` callback, which runs after the last frame (never before
 *   one), or with `completed: false` when the owner was retired or the queue
 *   reset first (the socket was abandoned, so no teardown is owed).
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
  /** True while `drain()` is processing this owner's frames. */
  draining: boolean;
  /** Set to stop an in-progress drain: the owner was retired, reset, or drained again. */
  drainAborted: boolean;
  /** True while a drain slice is executing (as opposed to waiting for its continuation). */
  drainExecuting: boolean;
  /** Set while a sliced drain waits for its continuation: ends it early. */
  endSlicedDrain: (() => void) | null;
  /** Callers waiting for the drain to settle. */
  settleCallbacks: Array<(completed: boolean) => void>;
}

interface QueuedFrame {
  owner: OwnerImpl;
  data: unknown;
  /** Taken out by `drain()` while a slice was iterating; the slice skips it. */
  taken?: boolean;
}

export interface FrameQueue {
  /** One owner per socket. `process` handles one frame of that socket. */
  createOwner(process: (data: unknown) => void): FrameOwner;
  enqueue(owner: FrameOwner, data: unknown): void;
  /**
   * Process every frame `owner` has waiting, synchronously, in arrival order,
   * in one batch and with no time budget; then treat the owner as retired (its
   * later frames are ignored). A frame that throws is logged and the drain goes
   * on with the next one. Retiring the owner or `reset()` from inside a drained
   * frame stops the drain (the rest are dropped), and so does a nested
   * `drain()` of the same owner, which itself processes nothing.
   *
   * `onSettled`, if given, runs exactly once: synchronously inside this call when
   * the backlog fits one slice (or the owner has nothing waiting / was already
   * drained), otherwise after the final slice. `completed` is false when the
   * drain was cut short between slices by `retire()` / `reset()`. A second `drain()` of an owner
   * whose sliced drain is between slices adds its callback to that drain instead
   * of starting another.
   */
  drain(owner: FrameOwner, onSettled?: (completed: boolean) => void): void;
  /** Drop every waiting frame and cancel the continuation (user disconnect). */
  reset(): void;
  /** Frames waiting (including retired ones not yet compacted). */
  readonly pending: number;
  /** Diagnostics for the #9925 benchmark. */
  readonly stats: { slices: number; framesProcessed: number; framesDropped: number; yields: number; compactions: number };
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
  const stats = { slices: 0, framesProcessed: 0, framesDropped: 0, yields: 0, compactions: 0 };
  const drainingOwners = new Set<OwnerImpl>();

  const waiting = (): number => items.length - head;

  // Release processed slots. Copying the backlog after every slice would cost
  // the square of a long burst, so the copy only happens once the processed
  // prefix is more than half the array (amortised O(1) per frame); an emptied
  // queue is released at once.
  function compact(): void {
    if (head === 0) return;
    if (head >= items.length) {
      items = [];
      head = 0;
      return;
    }
    if (head * 2 <= items.length) return;
    items = items.slice(head);
    head = 0;
    stats.compactions++;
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
          // Already processed (or dropped) by a drain of its owner.
          if (frame.taken) continue;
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
        draining: false,
        drainAborted: false,
        drainExecuting: false,
        endSlicedDrain: null,
        settleCallbacks: [],
        retire() {
          // Retired from inside its own drain: drop the frames not yet run.
          if (owner.draining) owner.drainAborted = true;
          // Retired while its sliced drain waits for a continuation: end it now.
          if (owner.endSlicedDrain) owner.endSlicedDrain();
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
    drain(owner, onSettled) {
      const o = owner as OwnerImpl;
      // A drained frame closed the socket again and its close handler drained
      // re-entrantly: that handler's teardown runs next, so the outer drain must
      // not apply anything after it. Stop the outer drain; process nothing here.
      if (o.draining) {
        if (o.drainExecuting) {
          o.drainAborted = true;
          onSettled?.(true);
        } else if (onSettled) {
          // Sliced drain waiting for its continuation (the error that precedes a
          // close, then the close): the teardown waits for the last frame too.
          o.settleCallbacks.push(onSettled);
        }
        return;
      }
      if (!o.live) {
        onSettled?.(true);
        return;
      }
      o.live = false;
      // Take this owner's waiting frames out of the queue, in arrival order.
      const taken: unknown[] = [];
      for (let i = head; i < items.length; i++) {
        const f = items[i];
        if (f && f.owner === o && !f.taken) {
          taken.push(f.data);
          f.taken = true;
        }
      }
      if (!running && taken.length > 0) {
        // No slice is iterating the array: remove them now.
        items = items.slice(head).filter((f) => !f.taken);
        head = 0;
      }
      if (taken.length === 0) {
        onSettled?.(true);
        return;
      }
      o.draining = true;
      o.drainAborted = false;
      drainingOwners.add(o);
      if (onSettled) o.settleCallbacks.push(onSettled);
      const t = opts.timing();
      let next = 0;
      let cancelSlice: (() => void) | null = null;

      const settle = (completed: boolean): void => {
        o.draining = false;
        o.drainExecuting = false;
        o.endSlicedDrain = null;
        drainingOwners.delete(o);
        const cbs = o.settleCallbacks;
        o.settleCallbacks = [];
        for (const cb of cbs) {
          try {
            cb(completed);
          } catch (err) {
            console.error('[ws] A closed socket\'s teardown threw:', err);
          }
        }
      };

      // One slice: frames until the budget is spent (always at least one).
      const slice = (): void => {
        cancelSlice = null;
        o.endSlicedDrain = null;
        o.drainExecuting = true;
        const start = t.now();
        stats.slices++;
        try {
          opts.batch(() => {
            let done = 0;
            while (next < taken.length) {
              if (o.drainAborted) {
                stats.framesDropped += taken.length - next;
                next = taken.length;
                break;
              }
              if (done > 0 && t.now() - start >= t.budgetMs) {
                stats.yields++;
                break;
              }
              const data = taken[next];
              taken[next] = undefined;
              next++;
              done++;
              stats.framesProcessed++;
              try {
                o.process(data);
              } catch (err) {
                // A throwing frame must not cost the frames behind it, nor the
                // teardown the caller runs after the drain.
                console.error('[ws] Frame handler threw while draining a closed socket:', err);
              }
            }
          });
        } catch (err) {
          // The batch's end flushes the store's listeners; one that throws must
          // not escape into the close handler and skip its teardown.
          console.error('[ws] A store listener threw while flushing a closed socket\'s frames:', err);
        }
        o.drainExecuting = false;
        if (next < taken.length && !o.drainAborted) {
          // Yield to whatever the platform queued (touches included), then go on.
          o.endSlicedDrain = () => {
            if (cancelSlice) { cancelSlice(); cancelSlice = null; }
            stats.framesDropped += taken.length - next;
            next = taken.length;
            settle(false);
          };
          cancelSlice = t.schedule(slice);
          return;
        }
        // Aborted from inside a frame (a drained frame retired the owner): the
        // caller's teardown still runs, as it did when the drain was one block.
        settle(true);
      };
      // `slice()` can only throw from `t.schedule` (the frame handlers and the
      // batch's flush are caught inside it), and that runs before any continuation
      // exists, so there is nothing orphaned to run later. What WOULD be left is
      // this drain stuck in `draining` with its waiting frames: end it here (its
      // callbacks get `completed: false`) and let the caller's catch run the teardown.
      try {
        slice();
      } catch (err) {
        // (assigned inside `slice`, which TypeScript's flow analysis cannot see)
        const pending = cancelSlice as (() => void) | null;
        if (pending) { pending(); cancelSlice = null; }
        if (o.draining) {
          stats.framesDropped += taken.length - next;
          next = taken.length;
          settle(false);
        }
        throw err;
      }
    },
    reset() {
      // A drain in progress (a drained frame disconnected) stops too.
      drainingOwners.forEach((o) => {
        o.drainAborted = true;
        // Between slices there is no frame to notice the flag: end it here.
        if (o.endSlicedDrain) o.endSlicedDrain();
      });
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
