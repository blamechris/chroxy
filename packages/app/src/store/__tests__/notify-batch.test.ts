/**
 * #9925 — deferred subscriber notification on a Zustand store.
 */
import React from 'react';
import { act, create as render } from 'react-test-renderer';
import { create } from 'zustand';
import { createNotifyBatcher, withNotifyBatching } from '../notify-batch';

interface S { a: number; b: number; inc: () => void }

function makeStore() {
  const batcher = createNotifyBatcher();
  const store = create<S>(withNotifyBatching(batcher, (set) => ({
    a: 0,
    b: 0,
    inc: () => set((s) => ({ a: s.a + 1 })),
  })));
  return { batcher, store };
}

describe('notify batching (#9925)', () => {
  it('outside a batch, every write notifies as before', () => {
    const { store } = makeStore();
    const calls: Array<[number, number]> = [];
    store.subscribe((s, prev) => calls.push([s.a, prev.a]));
    store.getState().inc();
    store.setState({ a: 5 });
    expect(calls).toEqual([[1, 0], [5, 1]]);
  });

  it('inside a batch, state updates at once but listeners run once at the end with (final, start)', () => {
    const { store, batcher } = makeStore();
    const calls: Array<[number, number]> = [];
    store.subscribe((s, prev) => calls.push([s.a, prev.a]));
    batcher.batch(() => {
      store.getState().inc();
      expect(store.getState().a).toBe(1); // readers see every write
      store.setState({ a: 7 });
      store.getState().inc();
      expect(calls).toEqual([]);
    });
    expect(calls).toEqual([[8, 0]]);
    expect(batcher.stats.stateChanges).toBe(3);
    expect(batcher.stats.notifications).toBe(1);
  });

  it('nested batches flush once, at the outermost end', () => {
    const { store, batcher } = makeStore();
    let n = 0;
    store.subscribe(() => { n++; });
    batcher.batch(() => {
      store.setState({ a: 1 });
      batcher.batch(() => { store.setState({ b: 1 }); });
      expect(n).toBe(0);
    });
    expect(n).toBe(1);
  });

  it('a batch with no state change notifies nobody', () => {
    const { store, batcher } = makeStore();
    let n = 0;
    store.subscribe(() => { n++; });
    batcher.batch(() => {});
    expect(n).toBe(0);
  });

  it('flushes even when the batched work throws', () => {
    const { store, batcher } = makeStore();
    let n = 0;
    store.subscribe(() => { n++; });
    expect(() => batcher.batch(() => { store.setState({ a: 1 }); throw new Error('boom'); })).toThrow('boom');
    expect(n).toBe(1);
    expect(batcher.isBatching()).toBe(false);
  });

  it('an unsubscribed listener is not called at the flush', () => {
    const { store, batcher } = makeStore();
    let n = 0;
    const unsub = store.subscribe(() => { n++; });
    batcher.batch(() => {
      store.setState({ a: 1 });
      unsub();
    });
    expect(n).toBe(0);
  });

  it('covers the React hook: its subscription runs the selector once per batch, not once per write', () => {
    const { store, batcher } = makeStore();
    // React already coalesces the RENDERS inside act(); what each store write
    // cost before #9925 was the hook's subscription re-running its selector.
    let selectorCalls = 0;
    function A() {
      const a = store((s) => { selectorCalls++; return s.a; });
      return React.createElement('Text', null, String(a));
    }
    let tree: ReturnType<typeof render>;
    act(() => { tree = render(React.createElement(A)); });
    selectorCalls = 0;
    act(() => {
      batcher.batch(() => {
        for (let i = 0; i < 50; i++) store.getState().inc();
      });
    });
    // One notification (plus the re-render's own read or two), not 50.
    expect(selectorCalls).toBeGreaterThan(0);
    expect(selectorCalls).toBeLessThan(5);
    expect(JSON.stringify(tree!.toJSON())).toContain('50');
    act(() => { tree!.unmount(); });
  });
});
