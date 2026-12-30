import { StrictMode, useRef } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, cleanup, act } from '@testing-library/react'
import { useCollapsedHeaderControls, type CollapsedHeaderState } from './useCollapsedHeaderControls'

// #8629 — jsdom lays nothing out, so the browser pieces are faked: widths come
// from getBoundingClientRect, and the observers are recorders. What is under
// test is the hook's own contract: what it collapses, and that it never leaves
// an observer behind.
afterEach(cleanup)

class FakeResizeObserver {
  static all: FakeResizeObserver[] = []
  observed = new Set<Element>()
  disconnected = false
  constructor(public cb: () => void) { FakeResizeObserver.all.push(this) }
  // A real ResizeObserver is reusable after disconnect(); observing again makes it live.
  observe(el: Element) { this.disconnected = false; this.observed.add(el) }
  disconnect() { this.disconnected = true; this.observed.clear() }
  static live() { return FakeResizeObserver.all.filter(o => !o.disconnected) }
}
class FakeMutationObserver {
  static all: FakeMutationObserver[] = []
  disconnected = false
  constructor(public cb: () => void) { FakeMutationObserver.all.push(this) }
  observe() { this.disconnected = false }
  disconnect() { this.disconnected = true }
  static live() { return FakeMutationObserver.all.filter(o => !o.disconnected) }
}

// `mystery` is a data-kind the menu has no rendering for (not in COLLAPSIBLE_HEADER_KINDS): the hook must leave it alone.
const WIDTHS: Record<string, number> = { model: 100, permission: 100, thinking: 100, mystery: 500, overflow: 44 }
let columnWidth = 250

function Probe({ onResult, withOverflow = false }: { onResult: (s: ReadonlySet<string>) => void; withOverflow?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  onResult(useCollapsedHeaderControls(ref).collapsed)
  return (
    <div>
    <div ref={ref} style={{ columnGap: '10px' }}>
      <span data-kind="model" />
      <span data-kind="permission" />
      <span data-kind="thinking" />
      <span data-kind="mystery" />
      <span />
    </div>
    {withOverflow && <span data-header-settings-overflow data-kind="overflow" />}
    </div>
  )
}

beforeEach(() => {
  FakeResizeObserver.all = []
  FakeMutationObserver.all = []
  columnWidth = 250
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('MutationObserver', FakeMutationObserver)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const kind = this.dataset?.kind
    const width = kind ? WIDTHS[kind] : this.hasAttribute('style') ? columnWidth : 0
    return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect
  })
  vi.spyOn(window, 'getComputedStyle').mockReturnValue({ columnGap: '10px' } as CSSStyleDeclaration)
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('useCollapsedHeaderControls (#8629)', () => {
  it('reserves a settings trigger only when the whole row cannot fit (#10134)', () => {
    let last: ReadonlySet<string> = new Set()
    render(<Probe withOverflow onResult={s => { last = s }} />)
    // 250 - 44 - 10 = 196: only the first 100px control fits beside the trigger.
    expect([...last]).toEqual(['permission', 'thinking'])
    columnWidth = 320
    act(() => FakeResizeObserver.live()[0]!.cb())
    expect([...last]).toEqual([])
    columnWidth = 319
    act(() => FakeResizeObserver.live()[0]!.cb())
    expect([...last]).toEqual(['thinking'])
  })

  it('collapses the controls that do not fit, measured from natural widths and the gap', () => {
    let last: ReadonlySet<string> = new Set()
    render(<Probe onResult={s => { last = s }} />)
    // 100 + 10 + 100 = 210 fits 250; the third (another 110) does not. Elements without a collapsible data-kind (none, or `mystery`) are ignored: collapsing one the menu cannot render would make it vanish.
    expect([...last]).toEqual(['thinking'])
  })

  it('re-measures when the column resizes', () => {
    let last: ReadonlySet<string> = new Set()
    render(<Probe onResult={s => { last = s }} />)
    columnWidth = 400
    act(() => FakeResizeObserver.live()[0]!.cb())
    expect([...last]).toEqual([])
    columnWidth = 90
    act(() => FakeResizeObserver.live()[0]!.cb())
    expect([...last].sort()).toEqual(['model', 'permission', 'thinking'])
  })

  it('disconnects both observers on unmount', () => {
    const { unmount } = render(<Probe onResult={() => {}} />)
    expect(FakeResizeObserver.live()).toHaveLength(1)
    expect(FakeMutationObserver.live()).toHaveLength(1)
    unmount()
    expect(FakeResizeObserver.live()).toHaveLength(0)
    expect(FakeMutationObserver.live()).toHaveLength(0)
  })

  it('leaves no duplicate observer behind under StrictMode double effects', () => {
    const { unmount } = render(<StrictMode><Probe onResult={() => {}} /></StrictMode>)
    expect(FakeResizeObserver.live()).toHaveLength(1)
    expect(FakeMutationObserver.live()).toHaveLength(1)
    unmount()
    expect(FakeResizeObserver.live()).toHaveLength(0)
    expect(FakeMutationObserver.live()).toHaveLength(0)
  })

  it('measures once and follows no later resize when there is no ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    let last: ReadonlySet<string> = new Set(['sentinel'])
    expect(() => render(<Probe onResult={s => { last = s }} />)).not.toThrow()
    // It still measures once (a layout engine exists here); it just cannot follow later resizes.
    expect([...last]).toEqual(['thinking'])
    expect(FakeResizeObserver.all).toHaveLength(0)
  })
})

// #9076 — a captioned control is measured from boxes that do not depend on whether
// its caption is shown: the select cell (bare) plus the root's gap plus the caption's
// own width (captioned). The mock gives each box a width by its class, whatever the
// state, which is what the stylesheet guarantees for a shed caption.
describe('useCollapsedHeaderControls caption sets (#9076)', () => {
  const CELL = { permission: 80, thinking: 60 }
  const CAPTION = { permission: 30, thinking: 20 }
  let shedRoots: ReadonlySet<string>

  function CaptionProbe({ onResult }: { onResult: (s: CollapsedHeaderState) => void }) {
    const ref = useRef<HTMLDivElement>(null)
    onResult(useCollapsedHeaderControls(ref))
    const captioned = (kind: 'permission' | 'thinking') => (
      <span data-kind={kind} data-caption-shed={shedRoots.has(kind) ? 'true' : undefined}>
        <label className="header-control-caption" data-owner={kind} />
        <span className="header-select-fit-cell" data-owner={kind} />
      </span>
    )
    return (
      <div ref={ref} style={{ columnGap: '10px' }}>
        <span data-kind="model" />
        {captioned('permission')}
        {captioned('thinking')}
      </div>
    )
  }

  beforeEach(() => {
    shedRoots = new Set()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const owner = this.dataset?.owner as 'permission' | 'thinking' | undefined
      let width: number
      if (owner && this.classList.contains('header-control-caption')) width = CAPTION[owner]
      else if (owner && this.classList.contains('header-select-fit-cell')) width = CELL[owner]
      else if (this.dataset?.kind === 'model') width = 100
      // A root is as wide as what is in the flow: its cell, plus the caption and a gap unless shed.
      else if (this.dataset?.kind === 'permission' || this.dataset?.kind === 'thinking') {
        const kind = this.dataset.kind
        width = CELL[kind] + (shedRoots.has(kind) ? 0 : 10 + CAPTION[kind])
      } else width = this.hasAttribute('style') ? columnWidth : 0
      return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect
    })
  })

  const result = (width: number) => {
    columnWidth = width
    let last: CollapsedHeaderState | null = null
    render(<CaptionProbe onResult={s => { last = s }} />)
    cleanup()
    return { collapsed: [...last!.collapsed], shed: [...last!.shedCaptions] }
  }

  it('shows both captions when the row holds them (100 + 10 + 120 + 10 + 90 = 330)', () => {
    expect(result(330)).toEqual({ collapsed: [], shed: [] })
  })

  it('sheds the thinking caption, then the permission caption, before a select leaves', () => {
    expect(result(320)).toEqual({ collapsed: [], shed: ['thinking'] })
    expect(result(290)).toEqual({ collapsed: [], shed: ['thinking', 'permission'] })
  })

  it('collapses a select only where a caption-free row (260) does', () => {
    expect(result(260)).toEqual({ collapsed: [], shed: ['thinking', 'permission'] })
    expect(result(259)).toEqual({ collapsed: ['thinking'], shed: [] })
  })

  it('reads the same widths whether the caption is shown or shed (a decision does not change its own measurement)', () => {
    shedRoots = new Set(['thinking', 'permission'])
    expect(result(260)).toEqual({ collapsed: [], shed: ['thinking', 'permission'] })
    expect(result(330)).toEqual({ collapsed: [], shed: [] })
  })

  it('keeps both sets\' identity across a re-measure that changes nothing', () => {
    columnWidth = 320
    const seen: CollapsedHeaderState[] = []
    render(<CaptionProbe onResult={s => seen.push(s)} />)
    const before = seen[seen.length - 1]!
    const renders = seen.length
    act(() => FakeResizeObserver.live()[0]!.cb())
    expect(seen).toHaveLength(renders)
    expect(seen[seen.length - 1]!.collapsed).toBe(before.collapsed)
    expect(seen[seen.length - 1]!.shedCaptions).toBe(before.shedCaptions)
    // A change to one set keeps the other's identity.
    columnWidth = 290
    act(() => FakeResizeObserver.live()[0]!.cb())
    const after = seen[seen.length - 1]!
    expect([...after.shedCaptions].sort()).toEqual(['permission', 'thinking'])
    expect(after.collapsed).toBe(before.collapsed)
  })
})
