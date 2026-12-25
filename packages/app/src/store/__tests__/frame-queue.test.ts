/**
 * #9925 — the incoming-frame queue: order, slicing, generations, reset.
 * Clock and scheduler are injected; nothing here waits on real time.
 */
import { createFrameQueue, type FrameQueueTiming } from '../frame-queue';

function harness(budgetMs = 3) {
  let clock = 0;
  const tasks: Array<() => void> = [];
  const timing: FrameQueueTiming = {
    now: () => clock,
    budgetMs,
    schedule(cb) {
      tasks.push(cb);
      return () => {
        const i = tasks.indexOf(cb);
        if (i >= 0) tasks.splice(i, 1);
      };
    },
  };
  const batches: string[][] = [];
  let open: string[] | null = null;
  const queue = createFrameQueue({
    timing: () => timing,
    batch: (fn) => {
      const outer = open === null;
      if (outer) open = [];
      try {
        return fn();
      } finally {
        if (outer) {
          batches.push(open!);
          open = null;
        }
      }
    },
  });
  const seen: string[] = [];
  // Each processed frame costs 1 ms of clock.
  const processor = (tag: string) => (data: unknown) => {
    seen.push(`${tag}:${String(data)}`);
    open?.push(String(data));
    clock += 1;
  };
  return {
    queue,
    tasks,
    seen,
    batches,
    processor,
    advance: (ms: number) => { clock += ms; },
    runNext: () => { const t = tasks.shift(); if (t) t(); return !!t; },
    runAll: () => { let n = 0; while (tasks.length) { tasks.shift()!(); n++; } return n; },
  };
}

describe('frame queue (#9925)', () => {
  it('processes a frame synchronously when nothing is waiting and the slice has budget', () => {
    const h = harness();
    const owner = h.queue.createOwner(h.processor('a'));
    h.queue.enqueue(owner, 1);
    expect(h.seen).toEqual(['a:1']);
    expect(h.queue.pending).toBe(0);
  });

  it('stops a burst at the budget, leaves the rest for the continuation, and keeps arrival order', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 10; i++) h.queue.enqueue(owner, i);
    // 3 ms of budget at 1 ms per frame: frames 1-3 ran inline, 4-10 wait.
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:3']);
    expect(h.queue.pending).toBe(7);
    expect(h.runNext()).toBe(true);
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'a:6']);
    h.runAll();
    expect(h.seen.map((s) => Number(s.slice(2)))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(h.queue.pending).toBe(0);
  });

  it('runs one batch per continuation slice', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 9; i++) h.queue.enqueue(owner, i);
    h.batches.length = 0;
    h.runAll();
    expect(h.batches).toEqual([['4', '5', '6'], ['7', '8', '9']]);
  });

  it('never runs a later frame ahead of a waiting one, even when the new frame arrives with budget', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 5; i++) h.queue.enqueue(owner, i);
    expect(h.queue.pending).toBe(2);
    // Arrives after the clock moved on: the slice would have budget again, but
    // frames 4 and 5 are still waiting, so 6 must queue behind them.
    h.advance(-10);
    h.queue.enqueue(owner, 6);
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:3']);
    h.runAll();
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'a:6']);
  });

  it('gives a frame on a later macrotask a fresh slice', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 3; i++) h.queue.enqueue(owner, i);
    h.runAll(); // the slice's continuation closes it
    h.queue.enqueue(owner, 4);
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:3', 'a:4']);
  });

  it('always makes progress: a frame slower than the whole budget still runs, one per slice', () => {
    const h = harness(3);
    const owner = h.queue.createOwner((d) => { h.seen.push(String(d)); h.advance(50); });
    h.queue.enqueue(owner, 1);
    h.queue.enqueue(owner, 2);
    h.queue.enqueue(owner, 3);
    expect(h.seen).toEqual(['1']);
    h.runNext();
    expect(h.seen).toEqual(['1', '2']);
    h.runNext();
    expect(h.seen).toEqual(['1', '2', '3']);
  });

  it('a retired owner\'s waiting frames are dropped and its later frames ignored; another owner continues in order', () => {
    const h = harness(2);
    const old = h.queue.createOwner(h.processor('old'));
    for (let i = 1; i <= 5; i++) h.queue.enqueue(old, i);
    expect(h.seen).toEqual(['old:1', 'old:2']);
    const fresh = h.queue.createOwner(h.processor('new'));
    old.retire();
    expect(old.live).toBe(false);
    h.queue.enqueue(old, 6);
    h.queue.enqueue(fresh, 1);
    h.queue.enqueue(fresh, 2);
    h.runAll();
    expect(h.seen).toEqual(['old:1', 'old:2', 'new:1', 'new:2']);
    expect(h.queue.stats.framesDropped).toBe(4);
  });

  it('an owner retired by the frame being processed drops its frames behind it in the same slice', () => {
    const h = harness(100);
    const seen: number[] = [];
    let owner: ReturnType<typeof h.queue.createOwner> | null = null;
    owner = h.queue.createOwner((d) => {
      seen.push(Number(d));
      if (d === 2) owner!.retire();
    });
    // Enqueue from inside a running slice by re-entering through the processor of another owner.
    const feeder = h.queue.createOwner(() => {
      for (let i = 1; i <= 4; i++) h.queue.enqueue(owner!, i);
    });
    h.queue.enqueue(feeder, 'go');
    expect(seen).toEqual([1, 2]);
    expect(h.queue.pending).toBe(0);
  });

  it('reset() drops everything waiting and cancels the continuation', () => {
    const h = harness(2);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 6; i++) h.queue.enqueue(owner, i);
    expect(h.tasks).toHaveLength(1);
    h.queue.reset();
    expect(h.tasks).toHaveLength(0);
    expect(h.queue.pending).toBe(0);
    // A frame after reset gets a fresh slice and runs.
    h.queue.enqueue(owner, 7);
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:7']);
  });

  it('a frame that throws is not retried and does not stop the frames behind it', () => {
    const h = harness(100);
    const seen: number[] = [];
    const owner = h.queue.createOwner((d) => {
      if (d === 2) throw new Error('boom');
      seen.push(Number(d));
    });
    const feeder = h.queue.createOwner(() => {
      for (let i = 1; i <= 4; i++) h.queue.enqueue(owner, i);
    });
    expect(() => h.queue.enqueue(feeder, 'go')).toThrow('boom');
    expect(seen).toEqual([1]);
    h.runAll();
    expect(seen).toEqual([1, 3, 4]);
  });
});
