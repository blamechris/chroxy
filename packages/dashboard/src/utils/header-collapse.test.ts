import { describe, it, expect } from 'vitest'
import { collapsedHeaderControls, decideHeaderCaptions, sameKinds, type CaptionedHeaderControlWidth } from './header-collapse'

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

// #9076 — a caption never costs a control its place. A codex-shaped row where the
// permission and thinking controls carry a caption (30 and 24 px, 6 px gap).
describe('decideHeaderCaptions (#9076)', () => {
  const CAPTIONED: CaptionedHeaderControlWidth[] = [
    { kind: 'model', width: 160 },
    { kind: 'permission', width: 120 + 6 + 30, bareWidth: 120 },
    { kind: 'codex-sandbox', width: 190 },
    { kind: 'thinking', width: 90 + 6 + 24, bareWidth: 90 },
    { kind: 'thinking-effective', width: 110 },
  ]
  const decide = (available: number, row = CAPTIONED) => decideHeaderCaptions(row, GAP, available)
  // The row through the thinking select: both captions 650, permission caption only
  // 620, no captions 584. The readout (110 + 8) comes after.
  const FULL = 650
  const PERMISSION_ONLY = 620
  const BARE = 584

  it('shows both captions, and every control, when the whole row holds them', () => {
    const full = FULL + GAP + 110
    expect(decide(full)).toEqual({ collapsed: [], shedCaptions: [] })
    expect(decide(full + 200)).toEqual({ collapsed: [], shedCaptions: [] })
  })

  it('lets the readout go before a caption does', () => {
    // 650 holds model .. thinking with both captions; only the readout is left out. The readout
    // is not in the caption-free collapse at this width, and that is the one allowed exception.
    expect(decide(FULL + GAP + 110 - 1)).toEqual({ collapsed: ['thinking-effective'], shedCaptions: [] })
    expect(decide(FULL)).toEqual({ collapsed: ['thinking-effective'], shedCaptions: [] })
  })

  it('sheds the thinking caption first, keeping the permission caption', () => {
    expect(decide(FULL - 1)).toEqual({ collapsed: ['thinking-effective'], shedCaptions: ['thinking'] })
    expect(decide(PERMISSION_ONLY)).toEqual({ collapsed: ['thinking-effective'], shedCaptions: ['thinking'] })
  })

  it('sheds the permission caption too before it lets a select leave', () => {
    expect(decide(PERMISSION_ONLY - 1)).toEqual({ collapsed: ['thinking-effective'], shedCaptions: ['thinking', 'permission'] })
    expect(decide(BARE)).toEqual({ collapsed: ['thinking-effective'], shedCaptions: ['thinking', 'permission'] })
  })

  it('collapses a select exactly where a caption-free row does', () => {
    expect(decide(BARE - 1).collapsed).toEqual(['thinking', 'thinking-effective'])
    // The permission caption is still shown: the select the caption set cannot keep is already out.
    expect(decide(BARE - 1).shedCaptions).toEqual([])
  })

  it('collapses exactly what a caption-free row collapses, below the bare total', () => {
    for (const available of [TOTAL - 1, 600, 160 + 8 + 120 + 8 + 190 + 8 + 89, 160 + 8 + 119, 159]) {
      const bare = collapsedHeaderControls(CAPTIONED.map(c => ({ kind: c.kind, width: c.bareWidth ?? c.width })), GAP, available)
      expect(decide(available).collapsed.filter(k => k !== 'thinking-effective')).toEqual(bare.filter(k => k !== 'thinking-effective'))
    }
  })

  it('does not take a caption for a control that is not inline', () => {
    const { collapsed, shedCaptions } = decide(160 + 8 + 119)
    expect(collapsed).toEqual(['permission', 'codex-sandbox', 'thinking', 'thinking-effective'])
    expect(shedCaptions).toEqual([])
  })

  it('treats a control with no caption as having one width', () => {
    const plain = CAPTIONED.map(c => ({ kind: c.kind, width: c.bareWidth ?? c.width }))
    expect(decideHeaderCaptions(plain, GAP, TOTAL)).toEqual({ collapsed: [], shedCaptions: [] })
    expect(decideHeaderCaptions(plain, GAP, TOTAL - 1)).toEqual({ collapsed: ['thinking-effective'], shedCaptions: [] })
  })

  it('cannot tell, and neither collapses nor sheds, when nothing was measured', () => {
    expect(decideHeaderCaptions(CAPTIONED.map(c => ({ kind: c.kind, width: 0, bareWidth: 0 })), GAP, 0)).toEqual({ collapsed: [], shedCaptions: [] })
    expect(decideHeaderCaptions([], GAP, 0)).toEqual({ collapsed: [], shedCaptions: [] })
  })

  it('holds the rule over generated width tables', () => {
    // mulberry32, fixed seed: deterministic.
    let seed = 0x9076
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))
    for (let i = 0; i < 400; i++) {
      const gap = int(0, 12)
      const row: CaptionedHeaderControlWidth[] = [{ kind: 'model', width: int(60, 240) }]
      const permission = int(60, 160)
      row.push({ kind: 'permission', width: permission + int(0, 14) + int(20, 90), bareWidth: permission })
      if (rand() < 0.5) row.push({ kind: 'codex-sandbox', width: int(80, 220) })
      const thinking = int(50, 130)
      row.push({ kind: 'thinking', width: thinking + int(0, 14) + int(20, 90), bareWidth: thinking })
      if (rand() < 0.7) row.push({ kind: 'thinking-effective', width: int(60, 160) })
      const available = int(0, 1000)
      const { collapsed, shedCaptions } = decideHeaderCaptions(row, gap, available)
      const bare = collapsedHeaderControls(row.map(c => ({ kind: c.kind, width: c.bareWidth ?? c.width })), gap, available)
      const minusReadout = (kinds: string[]) => kinds.filter(k => k !== 'thinking-effective')
      expect(minusReadout(collapsed), `case ${i}`).toEqual(minusReadout(bare))
      for (const kind of shedCaptions) {
        expect(collapsed.includes(kind), `case ${i}: ${kind} shed though collapsed`).toBe(false)
        expect(['permission', 'thinking'].includes(kind), `case ${i}: ${kind} has no caption`).toBe(true)
      }
      if (shedCaptions.includes('permission') && !collapsed.includes('thinking')) {
        expect(shedCaptions.includes('thinking'), `case ${i}: the thinking caption shown while the permission caption is shed`).toBe(true)
      }
    }
  })
})
