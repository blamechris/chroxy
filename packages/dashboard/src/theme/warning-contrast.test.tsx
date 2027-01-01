import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { StreamStallChip } from '../components/StreamStallChip'
import { applyTheme } from './theme-engine'
import { BUILT_IN_THEMES, getThemeById } from './themes'

beforeAll(() => {
  const style = document.createElement('style')
  style.textContent = ['theme.css', 'components.css'].map(file => readFileSync(resolve(__dirname, file), 'utf8')).join('\n')
  document.head.appendChild(style)
  return () => style.remove()
})

afterEach(() => {
  cleanup()
  applyTheme(getThemeById('default'))
})

it('keeps the original dot, progress and tint colors and clears indicator overrides on theme change', () => {
  for (const [id, indicator, tint] of [
    ['light', '#d97706', '#d9770618'],
    ['solarized', '#b58900', '#b5890022'],
    ['monokai', '#fd971f', '#fd971f22'],
    ['nord', '#ebcb8b', '#ebcb8b22'],
  ] as const) {
    applyTheme(getThemeById(id))
    const root = getComputedStyle(document.documentElement)
    expect(root.getPropertyValue('--warning-indicator').trim()).toBe(indicator)
    expect(root.getPropertyValue('--warning-bg-subtle').trim()).toBe(tint)
  }
  applyTheme(getThemeById('default'))
  expect(document.documentElement.style.getPropertyValue('--warning-indicator')).toBe('')
})

type RGB = [number, number, number]

// Composite sRGB channels first. Only the resulting opaque colors are linearized.
function blend(fg: RGB, bg: RGB, alpha: number): RGB {
  return fg.map((v, i) => v * alpha + bg[i]! * (1 - alpha)) as RGB
}

function luminance(rgb: RGB): number {
  const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
}

it.each(BUILT_IN_THEMES)('$name warning text clears 4.5:1 on its composited surfaces (#10404)', theme => {
  applyTheme(theme)
  const root = getComputedStyle(document.documentElement)
  function paint(token: string, base?: RGB): RGB {
    const hex = root.getPropertyValue(`--${token}`).trim()
    expect(hex, token).toMatch(base ? /^#[\da-f]{6}([\da-f]{2})?$/i : /^#[\da-f]{6}$/i)
    const channel = (i: number) => parseInt(hex.slice(i, i + 2), 16) / 255
    const rgb: RGB = [channel(1), channel(3), channel(5)]
    return base && hex.length === 9 ? blend(rgb, base, channel(7)) : rgb
  }
  const fg = paint('warning-fg')
  const check = (label: string, bg: RGB, text = fg) => {
    const a = luminance(text)
    const b = luminance(bg)
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    expect.soft(ratio, `${theme.name} ${label}: ${ratio.toFixed(3)}:1`).toBeGreaterThanOrEqual(4.5)
  }

  const primary = paint('bg-primary')
  const chip = paint('warning-bg-subtle', primary)
  check('chat chip / workspace notice', chip)
  check('MCP form / file viewer', paint('warning-bg-subtle', paint('bg-secondary')))
  check('provider hint', paint('warning-bg-subtle', paint('bg-modal')))
  const tool = paint('bg-tool-bubble')
  check('Task', paint('warning-bg-subtle', tool))
  check('failed Task', paint('warning-bg-subtle', paint('accent-red-light', tool)))
  check('terminated Task in a group', paint('warning-bg-subtle', paint('accent-orange-light', tool)))

  render(<StreamStallChip errorText="Stream stalled" onViewLogs={() => {}} />)
  const logs = screen.getByTestId('stream-stall-chip-view-logs')
  const opacity = Number(getComputedStyle(logs).opacity || 1)
  const dimmed = blend(fg, chip, opacity)
  check('View logs', chip, dimmed)
  // Hover/focus inverts the button, with the whole button still over the chip.
  check('View logs hover/focus', dimmed, blend(primary, chip, opacity))
})
