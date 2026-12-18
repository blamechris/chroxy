/**
 * #8514 — when the chat follows the bottom and when it must not.
 *
 * The event ORDER these tests encode comes from a trace measured in Chromium,
 * not from the test environment (jsdom has no frames, no layout and no
 * scroll-event dispatch). In a browser a frame's `scroll` events run BEFORE that
 * frame's animation-frame callbacks and before ResizeObserver callbacks, and a
 * write's own scroll event arrives a frame after the write. Here the animation
 * frame queue is a list the test flushes by hand, element geometry is set by
 * hand, and the observers' callbacks are fired by hand, so the order is the
 * test's to state.
 *
 * Numbers are the measured ones: following at the bottom with scrollTop 779,
 * scrollHeight 1170, clientHeight 391; the Send grows the list to 1352 with a
 * 353 px viewport; the thinking window then adds 102 px while the working strip
 * takes 20 px off the viewport (1454 / 333), a 122 px gap.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { ChatView, type ChatViewMessage } from './ChatView'

function makeMessages(count: number): ChatViewMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}`,
    type: 'response' as const,
    content: `Message ${i}`,
    timestamp: 1000 + i,
  }))
}

// ---- a browser-ordered frame queue and observer stubs ----------------------

let frames: Array<() => void> = []
type ObserverEntry = { cb: (entries: unknown[], observer: unknown) => void; targets: Element[]; self: unknown }
const observers = new Set<ObserverEntry>()
const realRaf = window.requestAnimationFrame
const realCancel = window.cancelAnimationFrame
const realRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver

beforeEach(() => {
  frames = []
  observers.clear()
  let n = 0
  const pending = new Map<number, () => void>()
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = ++n
    const fn = () => { pending.delete(id); cb(0) }
    pending.set(id, fn)
    frames.push(fn)
    return id
  }) as typeof window.requestAnimationFrame
  window.cancelAnimationFrame = ((id: number) => {
    const fn = pending.get(id)
    pending.delete(id)
    if (fn) frames = frames.filter(f => f !== fn)
  }) as typeof window.cancelAnimationFrame
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    entry: ObserverEntry
    constructor(cb: ObserverEntry['cb']) { this.entry = { cb, targets: [], self: this }; observers.add(this.entry) }
    observe(t: Element) { this.entry.targets.push(t) }
    unobserve() {}
    disconnect() { observers.delete(this.entry) }
  }
})

afterEach(() => {
  cleanup()
  window.requestAnimationFrame = realRaf
  window.cancelAnimationFrame = realCancel
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = realRO
})

/** One frame: run the callbacks queued BEFORE it started (later ones wait). */
async function runFrame() {
  const batch = frames
  frames = []
  await act(async () => { for (const f of batch) f() })
}
/** Let MutationObserver microtasks land, then run a frame. */
async function settleThenFrame() {
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
  await runFrame()
}
/** A browser calls the callback with the entries array and the observer itself. */
async function fireObservers(only?: (o: ObserverEntry) => boolean) {
  await act(async () => { for (const o of Array.from(observers)) if (!only || only(o)) o.cb([{}], o.self) })
}
/** The list's row observer: the one that watches the rows, not the container itself. */
async function fireRowObservers() {
  const container = screen.getByTestId('chat-messages')
  await fireObservers(o => !o.targets.includes(container))
}

function installScroller(el: HTMLElement, geometry: { top: number; height: number; client: number }) {
  let { top, height, client } = geometry
  let writes = 0
  const clamp = (v: number) => Math.max(0, Math.min(v, height - client))
  Object.defineProperty(el, 'scrollHeight', { get: () => height, configurable: true })
  Object.defineProperty(el, 'clientHeight', { get: () => client, configurable: true })
  Object.defineProperty(el, 'scrollTop', {
    get: () => top,
    set: (v: number) => { writes++; top = clamp(v) },
    configurable: true,
  })
  return {
    get top() { return top },
    get writes() { return writes },
    /** A position the browser reports past the range (an overscroll bounce): not clamped. */
    raw(next: number) { top = next },
    /** The layout changed under the view; the browser keeps scrollTop (clamped). */
    layout(next: { height?: number; client?: number; top?: number }) {
      if (next.height !== undefined) height = next.height
      if (next.client !== undefined) client = next.client
      if (next.top !== undefined) top = next.top
      top = clamp(top)
    },
  }
}

function controlShowing() {
  return screen.queryByTestId('scroll-to-bottom') !== null
}

const sendMessages: ChatViewMessage[] = [
  ...makeMessages(3),
  { id: 'u1', type: 'user_input', content: 'go', timestamp: 2000 },
  { id: 'ph', type: 'thinking', content: '', timestamp: 2001, thinkingStreaming: true },
]

/** Following at the measured bottom, idle, with the mount frames already run. */
async function followingAtBottom() {
  const view = render(<ChatView messages={makeMessages(3)} isStreaming={false} scrollToBottomSignal={0} />)
  const container = screen.getByTestId('chat-messages')
  const scroller = installScroller(container, { top: 779, height: 1170, client: 391 })
  await runFrame()
  await act(async () => { fireEvent.scroll(container) })
  expect(controlShowing()).toBe(false)
  return { view, container, scroller }
}

/** The Send: user bubble + placeholder row appended, the signal bumped, streaming on. */
async function send(view: ReturnType<typeof render>, scroller: ReturnType<typeof installScroller>) {
  await act(async () => {
    view.rerender(<ChatView messages={sendMessages} isStreaming scrollToBottomSignal={1} />)
  })
  scroller.layout({ top: 797, height: 1352, client: 353 })
}

describe('following the bottom while the list grows (#8514)', () => {
  it('(a) a scroll event that arrives before the deferred writes does not end the follow', async () => {
    const { view, container, scroller } = await followingAtBottom()
    await send(view, scroller)

    // The browser dispatches the frame's scroll event BEFORE the queued callbacks.
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)

    await runFrame() // the deferred writes land
    expect(scroller.top).toBe(999)
    expect(controlShowing()).toBe(false)
    // The writes' own event (distance 0), the programmatic flag still held.
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)

    // The thinking window appears: +102 px of content, the working strip takes 20 px.
    scroller.layout({ height: 1454, client: 333 })
    await fireObservers()
    await settleThenFrame()
    expect(scroller.top).toBe(1121)
    expect(controlShowing()).toBe(false)
  })

  it('(b) the writes\' own event, delivered after the window is laid out, does not end the follow', async () => {
    const { view, container, scroller } = await followingAtBottom()
    await send(view, scroller)

    await runFrame() // the deferred writes land: 999
    expect(scroller.top).toBe(999)
    expect(controlShowing()).toBe(false)

    // Next frame: the window is laid out, then the writes' event arrives with no movement.
    scroller.layout({ height: 1454, client: 333 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)

    await fireObservers()
    await settleThenFrame()
    expect(scroller.top).toBe(1121)
    expect(controlShowing()).toBe(false)
  })

  it('(c) a reader who moves up by position alone during a stream leaves the follow and is not pinned again', async () => {
    render(<ChatView messages={makeMessages(3)} isStreaming scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    const scroller = installScroller(container, { top: 3600, height: 4000, client: 400 })
    await act(async () => { fireEvent.scroll(container) }) // the position the view is known to be at
    await settleThenFrame() // the stream pin is installed and has written
    expect(scroller.top).toBe(3600)

    // No wheel, touch or key event: a page-position move (Shift+Space, find, an anchor, the track).
    scroller.layout({ top: 3300 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)

    const writes = scroller.writes
    await fireObservers()
    await settleThenFrame()
    expect(scroller.writes).toBe(writes)
    expect(scroller.top).toBe(3300)
  })

  it('(d) outside any keeping-at-the-bottom state a reader who wheels down after a row grew is scrolled up, as before', async () => {
    render(<ChatView messages={makeMessages(3)} isStreaming={false} scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    const scroller = installScroller(container, { top: 600, height: 1000, client: 400 })
    await runFrame()
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)

    // A long tool row is expanded below the reader: no scroll event. Then a 60 px wheel down.
    scroller.layout({ height: 1400 })
    const writes = scroller.writes
    await act(async () => {
      scroller.layout({ top: 660 })
      fireEvent.wheel(container, { deltaY: 60 })
      fireEvent.scroll(container)
    })
    expect(controlShowing()).toBe(true)
    await settleThenFrame()
    expect(scroller.writes).toBe(writes)
  })

  it('(e) while the pointer is held nothing is written when the window appears; the pin runs on release', async () => {
    render(<ChatView messages={makeMessages(3)} isStreaming scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    const scroller = installScroller(container, { top: 953, height: 1353, client: 400 })
    await act(async () => { fireEvent.scroll(container) })
    await settleThenFrame()
    await runFrame()
    expect(scroller.top).toBe(953)

    await act(async () => { fireEvent.pointerDown(container) })
    const writes = scroller.writes
    scroller.layout({ height: 1455, client: 380 })
    await act(async () => { fireEvent.scroll(container) })
    await fireObservers()
    await settleThenFrame()
    expect(scroller.writes).toBe(writes)
    expect(controlShowing()).toBe(false)

    await act(async () => { window.dispatchEvent(new Event('pointerup')) })
    expect(scroller.top).toBe(1075)
    expect(controlShowing()).toBe(false)
  })

  it('(e2) with no stream pin, a held pointer also keeps the growth event from writing', async () => {
    const view = render(<ChatView messages={makeMessages(3)} isStreaming={false} scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    const scroller = installScroller(container, { top: 600, height: 1000, client: 400 })
    await runFrame()
    await act(async () => { fireEvent.scroll(container) })

    // A deferred bottom write is pending (a message arrived); the pointer is held.
    await act(async () => { view.rerender(<ChatView messages={makeMessages(4)} isStreaming={false} scrollToBottomSignal={0} />) })
    await act(async () => { fireEvent.pointerDown(container) })
    const writes = scroller.writes
    scroller.layout({ height: 1200 })
    await act(async () => { fireEvent.scroll(container) })
    expect(scroller.writes).toBe(writes)
    expect(controlShowing()).toBe(false)
    await act(async () => { window.dispatchEvent(new Event('pointerup')) })
  })

  it('(g) a write the component made counts as the last known position, so a later move up is the reader', async () => {
    const { view, container, scroller } = await followingAtBottom()
    await send(view, scroller)
    await runFrame() // the deferred writes land: 999; their own event has not been delivered yet
    expect(scroller.top).toBe(999)
    expect(controlShowing()).toBe(false)

    // The reader moves up 150 px (849 is above the Send's 797 but below the written 999).
    scroller.layout({ top: 849 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
  })

  it('(f) the count-change write does not pull back a reader who left before it ran', async () => {
    const view = render(<ChatView messages={makeMessages(3)} isStreaming={false} scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    const scroller = installScroller(container, { top: 600, height: 1000, client: 400 })
    await runFrame()
    await act(async () => { fireEvent.scroll(container) })

    await act(async () => { view.rerender(<ChatView messages={makeMessages(4)} isStreaming={false} scrollToBottomSignal={0} />) })
    const writes = scroller.writes
    await act(async () => {
      scroller.layout({ top: 300 })
      fireEvent.wheel(container, { deltaY: -300 })
    })
    expect(controlShowing()).toBe(true)
    await runFrame()
    expect(scroller.writes).toBe(writes)
    expect(scroller.top).toBe(300)
  })
})

// ---- keyboard paging from the bottom during a thinking turn (#8514) ---------
//
// The positions below are the distances from the bottom of a measured Chromium
// PageUp (a smooth scroll that reports 2, 7, 9, 22, 36, 60, 79 px in turn) with the
// live thinking window rewriting its lines (a list change that does not make the
// list taller) between the events.

const PAGING = [2, 7, 9, 22, 36, 60, 79, 130]
const BOTTOM = 3600 // height 4000, viewport 400

async function streamingAtBottom() {
  render(<ChatView messages={makeMessages(3)} isStreaming scrollToBottomSignal={0} />)
  const container = screen.getByTestId('chat-messages')
  const scroller = installScroller(container, { top: BOTTOM, height: 4000, client: 400 })
  await act(async () => { fireEvent.scroll(container) })
  await settleThenFrame()
  await settleThenFrame()
  expect(controlShowing()).toBe(false)
  return { container, scroller }
}

/**
 * The window rewrites a line: the DOM changes (the list's mutation observer
 * schedules a pin for the next frame); no row box changes, so no resize callback
 * fires.
 */
async function mutate(container: HTMLElement) {
  await act(async () => { container.appendChild(document.createTextNode('.')) })
  await settleThenFrame()
}

describe('keyboard paging from the bottom during a thinking turn (#8514)', () => {
  for (const start of ['PageUp key', 'wheel up'] as const) {
    it(`(a) after a ${start} from the bottom no step of the smooth scroll resumes the follow or is written back`, async () => {
      const { container, scroller } = await streamingAtBottom()
      await act(async () => {
        if (start === 'PageUp key') fireEvent.keyDown(container, { key: 'PageUp' })
        else fireEvent.wheel(container, { deltaY: -300 })
      })
      expect(controlShowing()).toBe(true)
      const writes = scroller.writes
      for (const d of PAGING) {
        scroller.layout({ top: BOTTOM - d })
        await act(async () => { fireEvent.scroll(container) })
        expect(controlShowing()).toBe(true)
        await mutate(container)
        expect(scroller.writes).toBe(writes)
        expect(scroller.top).toBe(BOTTOM - d)
      }
    })
  }

  it('(b) a position-only move up (no gesture) inside the band is not written back by a list change that did not grow it', async () => {
    const { container, scroller } = await streamingAtBottom()
    const writes = scroller.writes
    for (const d of PAGING) {
      scroller.layout({ top: BOTTOM - d })
      await act(async () => { fireEvent.scroll(container) })
      await mutate(container)
      expect(scroller.writes).toBe(writes)
      expect(scroller.top).toBe(BOTTOM - d)
      // Marked as having left only once past the 100 px band.
      expect(controlShowing()).toBe(d >= 100)
    }
  })

  it('(b, other side) inside the band and unmarked, a change that GROWS the list is followed: the view is written to the new bottom', async () => {
    const { container, scroller } = await streamingAtBottom()
    scroller.layout({ top: BOTTOM - 2 })
    await act(async () => { fireEvent.scroll(container) })
    await mutate(container)
    expect(scroller.top).toBe(BOTTOM - 2) // no growth yet: no write
    scroller.layout({ height: 4040 })
    await mutate(container)
    expect(scroller.top).toBe(4040 - 400)
    expect(controlShowing()).toBe(false)
  })

  it('(d) a marked reader put at the bottom because the list got shorter rejoins the follow', async () => {
    const { container, scroller } = await streamingAtBottom()
    await act(async () => { fireEvent.wheel(container, { deltaY: -300 }) })
    scroller.layout({ top: BOTTOM - 60 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
    // The live window is removed: the list is 100 px shorter and the browser clamps the position.
    scroller.layout({ height: 3900 })
    expect(scroller.top).toBe(3500)
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)
  })

  it('(d) a marked reader at 60 px who wheels down to 5 px rejoins the follow', async () => {
    const { container, scroller } = await streamingAtBottom()
    await act(async () => { fireEvent.wheel(container, { deltaY: -300 }) })
    scroller.layout({ top: BOTTOM - 60 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
    await act(async () => {
      scroller.layout({ top: BOTTOM - 5 })
      fireEvent.wheel(container, { deltaY: 55 })
      fireEvent.scroll(container)
    })
    expect(controlShowing()).toBe(false)
    // Rejoining catches up the last few px, exactly as before.
    await settleThenFrame()
    expect(scroller.top).toBe(BOTTOM)
  })

  it('(e) PageUp, a first event 2 px from the bottom, then 40 px of growth before the second event: the reader stays left', async () => {
    const { container, scroller } = await streamingAtBottom()
    await act(async () => { fireEvent.keyDown(container, { key: 'PageUp' }) })
    scroller.layout({ top: BOTTOM - 2 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
    const writes = scroller.writes
    scroller.layout({ height: 4040 })
    await mutate(container)
    scroller.layout({ top: BOTTOM - 7 })
    await act(async () => { fireEvent.scroll(container) })
    await mutate(container)
    expect(scroller.writes).toBe(writes)
    expect(controlShowing()).toBe(true)
  })
})

// ---- the growth rule's clauses, each pinned on its own (#8514) ---------------

describe('the growth rule at the top of the scroll handler (#8514)', () => {
  it('a reader who has left is not pulled down by a scroll event that did not move up', async () => {
    const { container, scroller } = await streamingAtBottom()
    // A pin write holds the programmatic flag (frames not run), then the reader leaves.
    scroller.layout({ height: 4100 })
    await mutate(container)
    expect(scroller.top).toBe(3700)
    await act(async () => { fireEvent.wheel(container, { deltaY: -300 }) })
    scroller.layout({ top: 3400 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
    const writes = scroller.writes
    scroller.layout({ top: 3410 })
    await act(async () => { fireEvent.scroll(container) })
    expect(scroller.writes).toBe(writes)
    expect(scroller.top).toBe(3410)
    expect(controlShowing()).toBe(true)
  })

  it('the handler itself writes the new bottom when only a scroll event reports growth', async () => {
    const { container, scroller } = await streamingAtBottom()
    scroller.layout({ height: 4200 }) // no mutation, no observer callback
    await act(async () => { fireEvent.scroll(container) })
    expect(scroller.top).toBe(3800)
    expect(controlShowing()).toBe(false)
  })

  it('with no stream and nothing scheduled, a write already in flight is enough for growth under it to be followed', async () => {
    render(<ChatView messages={makeMessages(3)} isStreaming={false} scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    // The mount's bottom write is still in flight (its frame has not run).
    const scroller = installScroller(container, { top: 600, height: 1200, client: 400 })
    await act(async () => { fireEvent.scroll(container) })
    expect(scroller.top).toBe(800)
    expect(controlShowing()).toBe(false)
  })

  it('with no stream and no write in flight, a deferred bottom write that is pending is enough for growth under it to be followed', async () => {
    const view = render(<ChatView messages={makeMessages(3)} isStreaming={false} scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    const scroller = installScroller(container, { top: 600, height: 1000, client: 400 })
    await runFrame() // the mount write's frame passes
    await act(async () => { fireEvent.scroll(container) })
    await act(async () => { view.rerender(<ChatView messages={makeMessages(4)} isStreaming={false} scrollToBottomSignal={0} />) })
    scroller.layout({ height: 1200 }) // growth; the deferred write has not run
    await act(async () => { fireEvent.scroll(container) })
    expect(scroller.top).toBe(800)
    expect(controlShowing()).toBe(false)
  })

  it('a pointer released after a thumb drag inside the band pins the view back to the bottom even though nothing grew', async () => {
    const { container, scroller } = await streamingAtBottom()
    await act(async () => { fireEvent.pointerDown(container) })
    scroller.layout({ top: BOTTOM - 40 }) // dragged up 40 px; no scroll event is needed for the point
    await act(async () => { window.dispatchEvent(new Event('pointerup')) })
    expect(scroller.top).toBe(BOTTOM)
  })

  it('the baseline is the bottom the stream pin found: a smooth scroll up that starts after the stream began is not written back', async () => {
    // Following at the bottom while idle, then the stream starts (the pin's setup forgets the old baseline).
    const view = render(<ChatView messages={makeMessages(3)} isStreaming={false} scrollToBottomSignal={0} />)
    const container = screen.getByTestId('chat-messages')
    const scroller = installScroller(container, { top: BOTTOM, height: 4000, client: 400 })
    await runFrame()
    await act(async () => { fireEvent.scroll(container) })
    await act(async () => { view.rerender(<ChatView messages={makeMessages(3)} isStreaming scrollToBottomSignal={0} />) })
    await settleThenFrame()
    await settleThenFrame()
    const writes = scroller.writes
    scroller.layout({ top: BOTTOM - 2 })
    await act(async () => { fireEvent.scroll(container) })
    await mutate(container)
    expect(scroller.writes).toBe(writes)
    expect(scroller.top).toBe(BOTTOM - 2)
  })
})

// ---- the first step of a smooth scroll up, whatever its size (#8514) --------

describe('a reader who has left is not brought back by a first step of any size (#8514)', () => {
  for (const [name, first] of [['the WebKit trace: 1 px, then 25 px', 1], ['a fractional first step of 0.4 px, then 25 px', 0.4]] as const) {
    it(`PageUp from the bottom during a thinking turn, ${name}: nothing is written and the reader stays left`, async () => {
      const { container, scroller } = await streamingAtBottom()
      await act(async () => { fireEvent.keyDown(container, { key: 'PageUp' }) })
      expect(controlShowing()).toBe(true)
      const writes = scroller.writes
      for (const d of [first, 25]) {
        scroller.layout({ top: BOTTOM - d })
        await act(async () => { fireEvent.scroll(container) })
        expect(controlShowing()).toBe(true)
        await mutate(container)
        expect(scroller.writes).toBe(writes)
        expect(controlShowing()).toBe(true)
      }
    })
  }

  it('the list got shorter and the position was clamped to the new bottom: a reader who had left by a few px rejoins', async () => {
    const { container, scroller } = await streamingAtBottom()
    await act(async () => { fireEvent.wheel(container, { deltaY: -300 }) })
    scroller.layout({ top: BOTTOM - 3 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
    scroller.layout({ height: 3900 }) // range 3500; the position clamps to 3500 (it moved up)
    expect(scroller.top).toBe(3500)
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)
  })

  it('a reader who comes back down by smooth scroll to within 8 px rejoins', async () => {
    const { container, scroller } = await streamingAtBottom()
    await act(async () => { fireEvent.wheel(container, { deltaY: -300 }) })
    scroller.layout({ top: BOTTOM - 60 })
    await act(async () => { fireEvent.scroll(container) })
    for (const d of [40, 20, 12]) {
      scroller.layout({ top: BOTTOM - d })
      await act(async () => { fireEvent.scroll(container) })
      expect(controlShowing()).toBe(true)
    }
    scroller.layout({ top: BOTTOM - 5 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)
  })

  it('an event that moved up to exactly the bottom while the range did not change (an overscroll settling back) does not resume', async () => {
    const { container, scroller } = await streamingAtBottom()
    scroller.raw(BOTTOM + 20)
    await act(async () => { fireEvent.scroll(container) })
    await act(async () => { fireEvent.wheel(container, { deltaY: -300 }) })
    expect(controlShowing()).toBe(true)
    scroller.layout({ top: BOTTOM })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
  })
})

// ---- the pin's baseline, pinned from three sides (#8514) --------------------

describe('the stream pin\'s baseline (#8514)', () => {
  it('a shrunk range lowers the baseline, so growth after it is measured from the lower value', async () => {
    const { container, scroller } = await streamingAtBottom()
    scroller.layout({ top: BOTTOM - 60 })
    await act(async () => { fireEvent.scroll(container) }) // inside the band, unmarked
    scroller.layout({ height: 3980 }) // range 3580, still 40 px short of it
    const writes = scroller.writes
    await mutate(container)
    expect(scroller.writes).toBe(writes)
    scroller.layout({ height: 3995 }) // range 3595: 15 px of growth from 3580
    await mutate(container)
    expect(scroller.top).toBe(3595)
  })

  it('an event at the bottom sets the baseline to that range', async () => {
    const { container, scroller } = await streamingAtBottom()
    scroller.layout({ height: 4040, top: 3640 }) // the reader reached the new bottom; no pin ran
    await act(async () => { fireEvent.scroll(container) })
    scroller.layout({ top: 3638 })
    await act(async () => { fireEvent.scroll(container) })
    const writes = scroller.writes
    await mutate(container)
    expect(scroller.writes).toBe(writes)
    expect(scroller.top).toBe(3638)
  })

  it('the row observer calls the pin without arguments: a resize callback that did not grow the range writes nothing', async () => {
    const { container, scroller } = await streamingAtBottom()
    scroller.layout({ top: BOTTOM - 10 })
    await act(async () => { fireEvent.scroll(container) })
    const writes = scroller.writes
    await fireRowObservers()
    await settleThenFrame()
    expect(scroller.writes).toBe(writes)
    expect(scroller.top).toBe(BOTTOM - 10)
  })
})

// ---- what the clamp rule reads: the range recorded at each write (#8514) -----

describe('the range the clamp rule compares against (#8514)', () => {
  it('a pin write records the range it wrote at: a shrink before its own scroll event is delivered is still a clamp', async () => {
    const { container, scroller } = await streamingAtBottom()
    scroller.layout({ height: 4100 })
    await mutate(container) // the pin writes 3700
    expect(scroller.top).toBe(3700)
    await runFrame()
    await act(async () => { fireEvent.keyDown(container, { key: 'PageUp' }) })
    expect(controlShowing()).toBe(true)
    // The list shrinks below the grown size (range 3650, above the 3600 of the last event); the position clamps.
    scroller.layout({ height: 4050 })
    expect(scroller.top).toBe(3650)
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(false)
  })

  it('only an event AT the bottom can be a clamp: a 25 px step up in the frame of a shrink does not resume', async () => {
    const { container, scroller } = await streamingAtBottom()
    await act(async () => { fireEvent.wheel(container, { deltaY: -300 }) })
    expect(controlShowing()).toBe(true)
    // Range 3550 (smaller than the 3600 last seen); the position 25 px short of the new bottom.
    scroller.layout({ height: 3950, top: 3525 })
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
  })
})

// A null previous range cannot be reached after mount: `scrollToBottomNow` runs in
// the mount effect (before any scroll event can be dispatched) and records the
// range, and `handleScroll` records it before it branches. So there is no order of
// events in which a reader who has left meets the resume rule with a null previous
// range, and no test for "null counts as a clamp" is possible.

// ---- the compensation and search writes record the range too (#8514) ---------

describe('the range recorded by the compensation and search writes (#8514)', () => {
  const ROW_HEIGHT = 80
  const VIEWPORT = 400
  const TOTAL = 200
  let scrollHeightNow = TOTAL * ROW_HEIGHT // range 15600
  const rowHeights = new Map<string, number>()
  const spies: Array<{ mockRestore: () => void }> = []

  beforeEach(() => {
    scrollHeightNow = TOTAL * ROW_HEIGHT
    rowHeights.clear()
    spies.push(
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        const key = this.getAttribute('data-row-key')
        return key && rowHeights.has(key) ? (rowHeights.get(key) as number) : ROW_HEIGHT
      }),
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT),
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => scrollHeightNow),
    )
  })
  afterEach(() => { while (spies.length) spies.pop()!.mockRestore() })

  function setTop(el: HTMLElement, value: number) {
    Object.defineProperty(el, 'scrollTop', { value, writable: true, configurable: true })
  }

  /** A reader parked 200 px above the bottom of a long, windowed list, marked as having left. */
  async function parkedReader() {
    render(<ChatView messages={makeMessages(TOTAL)} isStreaming={false} />)
    const container = screen.getByTestId('chat-messages')
    await runFrame() // the mount write's frame
    setTop(container, 15400)
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
    return container
  }

  /** Grow a mounted row above the viewport and fire its observer: the compensation write adds `by` to scrollTop. */
  async function growRowAbove(by: number) {
    const target = Array.from(observers).find(o => o.targets.some(t => {
      const key = t.getAttribute('data-row-key')
      const idx = key ? Number(key.replace('msg-', '')) : -1
      return idx >= 160 && idx <= 166
    }))
    expect(target).toBeTruthy()
    const row = target!.targets.find(t => t.getAttribute('data-row-key'))!
    rowHeights.set(row.getAttribute('data-row-key')!, ROW_HEIGHT + by)
    await act(async () => { target!.cb([{}], target!.self) })
  }

  it('the compensation write records the range it wrote at (an overscroll that settles back is not a clamp)', async () => {
    const container = await parkedReader()
    scrollHeightNow = 15850 // range 15450 at the moment of the write
    await growRowAbove(100)
    expect(container.scrollTop).toBe(15500)
    setTop(container, 15450)
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
  })

  it('the early return for the compensation write\'s own scroll event records the range it saw', async () => {
    const container = await parkedReader()
    await growRowAbove(100)
    expect(container.scrollTop).toBe(15500)
    scrollHeightNow = 15850 // range 15450 when the write's own event arrives
    await act(async () => { fireEvent.scroll(container) })
    setTop(container, 15450)
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
  })

  it('the search write records the range it wrote at', async () => {
    function Harness() {
      const [sig, setSig] = useState(0)
      return (
        <>
          <button data-testid="summon" onClick={() => setSig(n => n + 1)}>summon</button>
          <ChatView messages={makeMessages(TOTAL)} isStreaming={false} openSearchSignal={sig} />
        </>
      )
    }
    render(<Harness />)
    const container = screen.getByTestId('chat-messages')
    await runFrame()
    setTop(container, 15400)
    await act(async () => { fireEvent.scroll(container) }) // the last event saw range 15600
    scrollHeightNow = 13400 // range 13000 when the jump is written
    await act(async () => { fireEvent.click(screen.getByTestId('summon')) })
    await act(async () => { fireEvent.change(screen.getByTestId('transcript-search-input'), { target: { value: 'Message 150' } }) })
    await runFrame()
    await runFrame() // the follow-up jump and its flag-clearing frame
    expect(container.scrollTop).toBeGreaterThan(13000)
    expect(controlShowing()).toBe(true)
    setTop(container, 13000) // moved up to exactly the bottom of the range the jump saw
    await act(async () => { fireEvent.scroll(container) })
    expect(controlShowing()).toBe(true)
  })
})
