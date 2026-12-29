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

  it('compacts the processed prefix only once it is more than half the array, keeping order and content', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    const n = 300;
    for (let i = 1; i <= n; i++) h.queue.enqueue(owner, i);
    const slices = h.runAll();
    expect(slices).toBeGreaterThan(90);
    expect(h.seen.map((s) => Number(s.slice(2)))).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    expect(h.queue.pending).toBe(0);
    // A copy per slice would be ~100 copies of the backlog; halving keeps it logarithmic.
    expect(h.queue.stats.compactions).toBeGreaterThan(0);
    expect(h.queue.stats.compactions).toBeLessThanOrEqual(Math.ceil(Math.log2(n)) + 1);
  });

  it('frames enqueued between compactions keep their place behind the uncompacted backlog', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 20; i++) h.queue.enqueue(owner, i);
    let next = 21;
    // Interleave new arrivals with continuations so the array is compacted (or not) mid-stream.
    while (h.runNext()) {
      if (next <= 60) { h.queue.enqueue(owner, next++); h.queue.enqueue(owner, next++); }
    }
    expect(h.seen.map((s) => Number(s.slice(2)))).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(h.queue.pending).toBe(0);
  });
});

describe('frame queue drain (#9925: a closed socket\'s frames are applied before its teardown)', () => {
  it('applies a backlog that fits one slice at once, in order, in one batch, and settles inside the call', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 6; i++) h.queue.enqueue(owner, i);
    expect(h.queue.pending).toBe(3);
    h.batches.length = 0;
    const settled: boolean[] = [];
    h.queue.drain(owner, (c) => settled.push(c));
    expect(h.seen.map((s) => Number(s.slice(2)))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(h.batches).toEqual([['4', '5', '6']]);
    expect(settled).toEqual([true]);
    expect(h.queue.pending).toBe(0);
    // The continuation that was armed finds nothing to do.
    h.runAll();
    expect(h.seen).toHaveLength(6);
  });

  it('applies a backlog larger than the slice budget in yielding slices, in order, and settles after the last frame', () => {
    const h = harness(3);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 20; i++) h.queue.enqueue(owner, i);
    const before = h.seen.length;
    h.batches.length = 0;
    const settled: boolean[] = [];
    h.queue.drain(owner, (c) => settled.push(c));
    // One slice ran inside the call; the rest waits for a macrotask, and the
    // caller's teardown has not run.
    expect(h.seen.length - before).toBeLessThanOrEqual(3);
    expect(settled).toEqual([]);
    expect(h.tasks.length).toBeGreaterThan(0);
    h.runAll();
    expect(h.seen.map((s) => Number(s.slice(2)))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(settled).toEqual([true]);
    expect(h.batches.length).toBeGreaterThan(2);
    for (const b of h.batches) expect(b.length).toBeLessThanOrEqual(3);
  });

  it('a second drain of the same owner between slices waits for the same last frame', () => {
    const h = harness(2);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 12; i++) h.queue.enqueue(owner, i);
    const order: string[] = [];
    h.queue.drain(owner, () => order.push('error'));
    h.queue.drain(owner, () => order.push('close'));
    expect(order).toEqual([]);
    h.runAll();
    expect(h.seen).toHaveLength(12);
    expect(order).toEqual(['error', 'close']);
  });

  it('retire() between slices drops the rest and settles with completed false', () => {
    const h = harness(2);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 12; i++) h.queue.enqueue(owner, i);
    const settled: boolean[] = [];
    h.queue.drain(owner, (c) => settled.push(c));
    const done = h.seen.length;
    owner.retire();
    expect(settled).toEqual([false]);
    h.runAll();
    expect(h.seen).toHaveLength(done);
  });

  it('reset() between slices drops the rest and settles with completed false', () => {
    const h = harness(2);
    const owner = h.queue.createOwner(h.processor('a'));
    for (let i = 1; i <= 12; i++) h.queue.enqueue(owner, i);
    const settled: boolean[] = [];
    h.queue.drain(owner, (c) => settled.push(c));
    const done = h.seen.length;
    h.queue.reset();
    expect(settled).toEqual([false]);
    h.runAll();
    expect(h.seen).toHaveLength(done);
  });

  describe('a scheduler that throws while a drain yields (#10132)', () => {
    function broken(total: number) {
      let clock = 0;
      let fail = false;
      const tasks: Array<() => void> = [];
      const q = createFrameQueue({
        timing: () => ({
          now: () => clock,
          budgetMs: 2,
          schedule(cb) {
            if (fail) throw new Error('no scheduler');
            tasks.push(cb);
            return () => undefined;
          },
        }),
        batch: (fn) => fn(),
      });
      const seen: unknown[] = [];
      const owner = q.createOwner((d) => { seen.push(d); clock += 1; });
      // Two frames run live and spend the slice; the rest wait.
      for (let i = 1; i <= total; i++) q.enqueue(owner, i);
      return { q, owner, seen, tasks, fail: () => { fail = true; } };
    }
    let errSpy: jest.SpyInstance;
    beforeEach(() => { errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => { errSpy.mockRestore(); });

    it('in the first slice: drops the rest and settles as completed, so the teardown runs once', () => {
      const h = broken(6);
      expect(h.q.pending).toBe(4);
      h.fail();
      const settled: boolean[] = [];
      h.q.drain(h.owner, (c) => settled.push(c));
      expect(settled).toEqual([true]);
      expect(h.q.stats.framesDropped).toBe(2);
      expect(h.q.pending).toBe(0);
      const again: boolean[] = [];
      h.q.drain(h.owner, (c) => again.push(c));
      expect(again).toEqual([true]);
    });

    it('in a later slice: the stranded frames are dropped and the teardown still runs once', () => {
      const h = broken(10);
      const settled: boolean[] = [];
      h.q.drain(h.owner, (c) => settled.push(c));
      expect(settled).toEqual([]);
      // [the live path's continuation, the drain's next slice]
      expect(h.tasks).toHaveLength(2);
      h.fail();
      h.tasks.pop()!(); // the second drain slice: applies two frames, then cannot schedule
      expect(h.seen).toHaveLength(6);
      expect(settled).toEqual([true]);
      expect(h.q.stats.framesDropped).toBe(4);
      expect(h.q.pending).toBe(0);
      const again: boolean[] = [];
      h.q.drain(h.owner, (c) => again.push(c));
      expect(again).toEqual([true]);
      expect(settled).toEqual([true]);
    });
  });

  it('leaves other owners\' frames queued in order, and ignores the drained owner\'s later frames', () => {
    const h = harness(2);
    const a = h.queue.createOwner(h.processor('a'));
    const b = h.queue.createOwner(h.processor('b'));
    h.queue.enqueue(a, 1);
    h.queue.enqueue(a, 2);
    h.queue.enqueue(b, 1);
    h.queue.enqueue(a, 3);
    h.queue.enqueue(b, 2);
    expect(h.seen).toEqual(['a:1', 'a:2']);
    h.queue.drain(a);
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:3']);
    expect(a.live).toBe(false);
    h.queue.enqueue(a, 4);
    h.queue.drain(a); // a second drain of an ended owner is a no-op
    h.runAll();
    expect(h.seen).toEqual(['a:1', 'a:2', 'a:3', 'b:1', 'b:2']);
  });

  it('a throwing frame is logged and the drain goes on with the frames behind it', () => {
    const h = harness(1);
    const seen: number[] = [];
    const owner = h.queue.createOwner((d) => {
      h.advance(1);
      if (d === 3) throw new Error('boom');
      seen.push(Number(d));
    });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (let i = 1; i <= 5; i++) h.queue.enqueue(owner, i);
      expect(seen).toEqual([1]);
      expect(() => h.queue.drain(owner)).not.toThrow();
      h.runAll();
      expect(seen).toEqual([1, 2, 4, 5]);
      expect(err).toHaveBeenCalledTimes(1);
    } finally {
      err.mockRestore();
    }
  });

  it('retiring the owner from inside a drained frame drops the rest', () => {
    const h = harness(1);
    const seen: number[] = [];
    let owner: ReturnType<typeof h.queue.createOwner> | null = null;
    owner = h.queue.createOwner((d) => {
      h.advance(1);
      seen.push(Number(d));
      if (d === 3) owner!.retire();
    });
    for (let i = 1; i <= 6; i++) h.queue.enqueue(owner, i);
    const dropped = h.queue.stats.framesDropped;
    h.queue.drain(owner);
    h.runAll();
    expect(seen).toEqual([1, 2, 3]);
    expect(h.queue.stats.framesDropped - dropped).toBe(3);
    expect(h.queue.pending).toBe(0);
  });

  it('reset() from inside a drained frame drops the rest', () => {
    const h = harness(1);
    const seen: number[] = [];
    const owner = h.queue.createOwner((d) => {
      h.advance(1);
      seen.push(Number(d));
      if (d === 2) h.queue.reset();
    });
    for (let i = 1; i <= 5; i++) h.queue.enqueue(owner, i);
    h.queue.drain(owner);
    h.runAll();
    expect(seen).toEqual([1, 2]);
    expect(h.queue.pending).toBe(0);
  });

  it('a nested drain of the same owner processes nothing and stops the outer drain (no double processing)', () => {
    const h = harness(1);
    const seen: number[] = [];
    let owner: ReturnType<typeof h.queue.createOwner> | null = null;
    owner = h.queue.createOwner((d) => {
      h.advance(1);
      seen.push(Number(d));
      // A drained frame closes the socket and its close handler drains again.
      if (d === 2) h.queue.drain(owner!);
    });
    for (let i = 1; i <= 5; i++) h.queue.enqueue(owner, i);
    h.queue.drain(owner);
    h.runAll();
    expect(seen).toEqual([1, 2]);
    expect(h.queue.pending).toBe(0);
    h.runAll();
    expect(seen).toEqual([1, 2]);
  });

  it('a drain started inside a running slice takes the owner\'s frames once; the slice skips them', () => {
    const h = harness(100);
    const seen: string[] = [];
    let victim: ReturnType<typeof h.queue.createOwner> | null = null;
    victim = h.queue.createOwner((d) => { seen.push(`v:${String(d)}`); });
    const other = h.queue.createOwner((d) => {
      seen.push(`o:${String(d)}`);
      if (d === 'close') h.queue.drain(victim!);
    });
    const feeder = h.queue.createOwner(() => {
      h.queue.enqueue(other, 'close');
      h.queue.enqueue(victim!, 1);
      h.queue.enqueue(other, 'after');
      h.queue.enqueue(victim!, 2);
    });
    h.queue.enqueue(feeder, 'go');
    h.runAll();
    expect(seen).toEqual(['o:close', 'v:1', 'v:2', 'o:after']);
    expect(h.queue.pending).toBe(0);
    // Each frame is accounted for once: the drained ones as processed, not
    // also as dropped when the slice reaches their old slots.
    expect(h.queue.stats.framesProcessed).toBe(5);
    expect(h.queue.stats.framesDropped).toBe(0);
  });
});
