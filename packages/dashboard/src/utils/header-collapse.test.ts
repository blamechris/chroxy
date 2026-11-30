import { describe, it, expect } from 'vitest'
import { collapsedHeaderControls, sameKinds } from './header-collapse'

// Natural widths of a codex header's five controls, in priority order, 8px apart.
const ROW = [
  { kind: 'model', width: 160 },
  { kind: 'permission', width: 120 },
  { kind: 'codex-sandbox', width: 190 },
  { kind: 'thinking', width: 90 },
  { kind: 'thinking-effective', width: 110 },
]
const GAP = 8
const TOTAL = ROW.reduce((sum, c) => sum + c.width, 0) + GAP * (ROW.length - 1) // 704

describe('collapsedHeaderControls (#8629)', () => {
  it('collapses nothing when the column holds every control', () => {
    expect(collapsedHeaderControls(ROW, GAP, TOTAL)).toEqual([])
    expect(collapsedHeaderControls(ROW, GAP, TOTAL + 300)).toEqual([])
  })

  it('collapses the lowest-priority control first, one pixel below the total', () => {
    expect(collapsedHeaderControls(ROW, GAP, TOTAL - 1)).toEqual(['thinking-effective'])
  })

  it('works down the priority order as the column narrows', () => {
    expect(collapsedHeaderControls(ROW, GAP, 160 + 8 + 120 + 8 + 190 + 8 + 90)).toEqual(['thinking-effective'])
    expect(collapsedHeaderControls(ROW, GAP, 160 + 8 + 120 + 8 + 190 + 8 + 89)).toEqual(['thinking', 'thinking-effective'])
    expect(collapsedHeaderControls(ROW, GAP, 160 + 8 + 120 + 8 + 189)).toEqual(['codex-sandbox', 'thinking', 'thinking-effective'])
    expect(collapsedHeaderControls(ROW, GAP, 160 + 8 + 119)).toEqual(['permission', 'codex-sandbox', 'thinking', 'thinking-effective'])
    expect(collapsedHeaderControls(ROW, GAP, 159)).toEqual(ROW.map(c => c.kind))
  })

  it('never lets a narrow later control keep a slot a wider earlier one was refused', () => {
    // 100 wide would fit beside the 160 model, but the 190 badge before it did not:
    // the collapsed set stays a suffix, so the priority order is the order of the list.
    const row = [{ kind: 'a', width: 160 }, { kind: 'b', width: 190 }, { kind: 'c', width: 20 }]
    expect(collapsedHeaderControls(row, GAP, 160 + GAP + 20)).toEqual(['b', 'c'])
  })

  it('counts the gap between controls and no trailing gap', () => {
    const row = [{ kind: 'a', width: 50 }, { kind: 'b', width: 50 }]
    expect(collapsedHeaderControls(row, 10, 110)).toEqual([])
    expect(collapsedHeaderControls(row, 10, 109)).toEqual(['b'])
  })

  it('does not collapse a control for sub-pixel layout noise', () => {
    expect(collapsedHeaderControls(ROW, GAP, TOTAL - 0.4)).toEqual([])
  })

  it('collapses every control in a column that has no width, when the controls themselves have one', () => {
    // A 390px phone whose right-hand group leaves the center column 0px wide.
    expect(collapsedHeaderControls(ROW, GAP, 0)).toEqual(ROW.map(c => c.kind))
  })

  it('cannot tell, and collapses nothing, when nothing was measured', () => {
    // jsdom lays nothing out. "Unmeasurable" must not read as "everything must collapse".
    expect(collapsedHeaderControls(ROW.map(c => ({ ...c, width: 0 })), GAP, 0)).toEqual([])
    expect(collapsedHeaderControls([], GAP, 0)).toEqual([])
  })

  it('is the same answer for the same widths, however often it is asked (no oscillation)', () => {
    const answers = Array.from({ length: 5 }, () => collapsedHeaderControls(ROW, GAP, 400))
    for (const a of answers) expect(a).toEqual(answers[0])
  })
})

describe('sameKinds', () => {
  it('compares members, not identity or order', () => {
    expect(sameKinds(new Set(['a', 'b']), new Set(['b', 'a']))).toBe(true)
    expect(sameKinds(new Set(['a']), new Set(['a', 'b']))).toBe(false)
    expect(sameKinds(new Set(['a', 'c']), new Set(['a', 'b']))).toBe(false)
    expect(sameKinds(new Set(), new Set())).toBe(true)
  })
})
