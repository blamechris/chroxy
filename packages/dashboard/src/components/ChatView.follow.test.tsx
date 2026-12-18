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
const observers = new Set<{ cb: () => void }>()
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
    entry: { cb: () => void }
    constructor(cb: () => void) { this.entry = { cb }; observers.add(this.entry) }
    observe() {}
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
async function fireObservers() {
  await act(async () => { for (const o of Array.from(observers)) o.cb() })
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
