/**
 * #10095 — the queued Edit / Cancel controls and the not-sent Edit (which reuses
 * `.msg-queued-edit`) keep their small visual but reach a 44x44px hit area through a
 * pseudo-element that extends past the button. jsdom does no layout, so this reads the
 * rule from the real components.css, as SessionContextMenuTapTarget.test.tsx does.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const css = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf-8')

/** The declaration block of the rule whose selector list contains `selector`. */
function ruleFor(selector: string): string {
  const re = /([^{}]+)\{([^{}]*)\}/g
  for (const m of css.matchAll(re)) {
    const list = m[1]!.replace(/\/\*[\s\S]*?\*\//g, '').split(',').map((s) => s.trim())
    if (list.includes(selector)) return m[2]!
  }
  throw new Error(`no rule for ${selector}`)
}
const px = (block: string, prop: string) => {
  const m = new RegExp(`(?:^|[\\s;])${prop}:\\s*([\\d.]+)px`).exec(block)
  return m ? Number.parseFloat(m[1]!) : Number.NaN
}

// The two hit areas never overlap: Edit's reaches at most (44 - 30) / 2 past its box, Cancel's
// (44 - 18) / 2, and the row gap plus Cancel's margin must cover both. queued-controls-layout.test.mjs
// proves the same in a real browser.
it('the gap plus the Cancel margin covers both hit-area overhangs', () => {
  const gap = px(ruleFor('.msg-queued'), 'gap')
  const margin = px(ruleFor('.msg-queued-edit + .msg-queued-cancel'), 'margin-left')
  expect(gap + margin).toBeGreaterThanOrEqual((44 - 30) / 2 + (44 - 18) / 2)
})

describe('#10095 — queued / not-sent Edit and Cancel hit areas', () => {
  for (const cls of ['.msg-queued-edit', '.msg-queued-cancel']) {
    it(`${cls} reaches a 44x44px hit area through ::after and stays positioned for it`, () => {
      const after = ruleFor(`${cls}::after`)
      expect(px(after, 'min-width')).toBeGreaterThanOrEqual(44)
      expect(px(after, 'min-height')).toBeGreaterThanOrEqual(44)
      expect(after).toMatch(/position:\s*absolute/)
      expect(ruleFor(cls)).toMatch(/position:\s*relative/)
    })
  }

  it('the visual size is unchanged: the controls themselves gain no min-size', () => {
    const edit = ruleFor('.msg-queued-edit')
    expect(edit).toMatch(/padding:\s*2px 6px/)
    // 30px wide at least: the width the 44px hit-area arithmetic below assumes (#10095)
    expect(px(edit, 'min-width')).toBe(30)
    expect(edit).not.toMatch(/min-height/)
    const cancel = ruleFor('.msg-queued-cancel')
    expect(px(cancel, 'width')).toBe(18)
    expect(px(cancel, 'height')).toBe(18)
  })
})
