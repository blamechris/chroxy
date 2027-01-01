import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { ContainerLostBanner } from '../components/ContainerLostBanner'
import { FolderTrustBanner } from '../components/FolderTrustBanner'
import { ResumeUnknownChip } from '../components/ResumeUnknownChip'
import { SessionNotFoundChip } from '../components/SessionNotFoundChip'
import { StreamStallChip } from '../components/StreamStallChip'
import { applyTheme } from './theme-engine'
import { BUILT_IN_THEMES, getThemeById } from './themes'

const style = document.createElement('style')
beforeAll(() => {
  style.textContent = ['theme.css', 'global.css', 'components.css', '../components/TodoList.css', '../components/SetupWizard.css']
    .map(file => readFileSync(resolve(__dirname, file), 'utf8')).join('\n')
  document.head.appendChild(style)
  return () => style.remove()
})

afterEach(() => {
  cleanup()
  applyTheme(getThemeById('default'))
})

it('uses the indicator palette on decorations and the text palette on warning labels', () => {
  // jsdom does not resolve nested var() fallbacks. Inspect the actual CSS rules.
  const rules = Array.from(style.sheet!.cssRules).filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
  const declaration = (selector: string, property: string) => rules
    .filter(rule => rule.selectorText.split(',').some(part => part.trim() === selector))
    .map(rule => rule.style.getPropertyValue(property).trim())
    .filter(Boolean).pop() ?? ''

  for (const [selector, property] of [
    ['.sidebar-session-dot.status-stale', 'background'],
    ['.tab-status-dot.status-stale', 'background'],
    ['.todo-list-item--in_progress .todo-list-marker', 'color'],
    ['.setup-wizard-dep-row--unknown .setup-wizard-dep-icon', 'color'],
    ['.setup-wizard-dep-row--checking .setup-wizard-dep-icon', 'color'],
    ['.provider-fix-hint', 'border-left-color'],
    ['.child-agent-warning', 'border-left-color'],
  ] as const) {
    expect.soft(declaration(selector, property), selector).toMatch(/^var\(--warning-indicator,\s*var\(--warning-fg\b/)
  }
  expect(declaration('body', 'background')).toBe('var(--bg-primary)')
  expect(declaration('.stream-stall-chip', 'background')).toBe('var(--warning-bg-subtle)')
  expect(declaration('.stream-stall-chip', 'color')).toBe('var(--warning-fg)')
  expect(declaration('.provider-fix-hint', 'border-left')).toMatch(/^3px solid/)
  expect(declaration('.provider-fix-hint-label', 'color')).toMatch(/^var\(--warning-fg\b/)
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
  for (const [id, fallback, tint] of [
    ['default', '#fbbf24', '#fbbf2422'],
    ['hacker', '#ccff00', '#ccff0022'],
    ['midnight', '#fbbf24', '#fbbf2422'],
    ['high-contrast', '#ffaa00', '#ffaa0033'],
  ] as const) {
    applyTheme(getThemeById(id))
    const root = getComputedStyle(document.documentElement)
    expect(root.getPropertyValue('--warning-indicator').trim()).toBe('')
    expect(root.getPropertyValue('--warning-fg').trim()).toBe(fallback)
    expect(root.getPropertyValue('--warning-bg-subtle').trim()).toBe(tint)
  }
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

  const actions = { onTrust: () => {}, onUntrust: () => {} }
  render(
    <>
      <StreamStallChip errorText="Stream stalled" onViewLogs={() => {}} />
      <ContainerLostBanner reattachError="No connection" onDismiss={() => {}} />
      <ResumeUnknownChip errorText="Cannot resume" attemptedResumeId="example" />
      <SessionNotFoundChip message="Not found" attemptedSessionId="example" onDismiss={() => {}} />
      <FolderTrustBanner entry={{ status: 'trusted', appliesFrom: 'next_turn' }} {...actions} />
      <FolderTrustBanner entry={{ status: 'untrusted', appliesFrom: 'restart', launchedWithProject: true }} {...actions} />
    </>,
  )
  for (const id of [
    'container-lost-banner-detail', 'resume-unknown-chip-id', 'session-not-found-chip-id',
    'folder-trust-applies', 'folder-trust-still-loaded',
  ]) {
    const detail = screen.getByTestId(id)
    expect(detail.closest('.stream-stall-chip')).not.toBeNull()
    check(id, chip, blend(fg, chip, Number(getComputedStyle(detail).opacity || 1)))
  }
  const logs = screen.getByTestId('stream-stall-chip-view-logs')
  const opacity = Number(getComputedStyle(logs).opacity || 1)
  const dimmed = blend(fg, chip, opacity)
  check('View logs', chip, dimmed)
  // Hover/focus inverts the button, with the whole button still over the chip.
  check('View logs hover/focus', dimmed, blend(primary, chip, opacity))
})
