/**
 * #9707: every control in the reconnect banner meets the 44px tap-target floor (AGENTS.md).
 *
 * Two limited contracts, since jsdom has no layout (the rendered box is measured in a real
 * browser by scripts/header-layout.test.mjs):
 *  - a text contract over components.css: the last min-height / min-width declared for the
 *    banner-scoped `.reconnect-banner .btn-retry` rule is 44px, with no height cap;
 *  - a DOM contract: in every state the banner has, every button it renders carries the
 *    `btn-retry` class that rule is scoped to, so a new control cannot dodge the floor.
 */
import { describe, test, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import * as fs from 'fs'
import * as path from 'path'
import { ReconnectBanner, type ReconnectBannerProps } from './ReconnectBanner'

afterEach(cleanup)

const css = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf-8')
const SELECTOR = '.reconnect-banner .btn-retry'

// Bodies (comments stripped) of the `selector-list { body }` blocks whose comma-separated
// list contains `selector` as an exact entry.
function rulesFor(selector: string): string[] {
  const bodies: string[] = []
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const m of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1]!.split(',').map((s) => s.trim())
    if (selectors.includes(selector)) bodies.push(m[2]!)
  }
  return bodies
}

function lastValue(bodies: string[], prop: string): string | null {
  let value: string | null = null
  const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'g')
  for (const body of bodies) {
    for (const m of body.matchAll(re)) value = m[1]!.trim()
  }
  return value
}

const noop = () => {}
const base: ReconnectBannerProps = { visible: true, attempt: 1, maxAttempts: 5, onRetry: noop }
const STATES: Array<[string, ReconnectBannerProps]> = [
  ['reconnecting', base],
  ['reconnecting with a retry countdown', { ...base, nextRetryAt: Date.now() + 5000 }],
  ['server restarting', { ...base, message: 'Server restarting...', restartEtaMs: 30000, restartingSince: Date.now(), shutdownReason: 'restart' }],
  ['server shut down', { ...base, shutdownReason: 'shutdown' }],
  ['server appears down', { ...base, terminal: true, message: 'Server appears to be down' }],
  ['disconnected', { ...base, terminal: true, announce: false, message: 'Disconnected from the server.' }],
  ['with Start Server', { ...base, terminal: true, onStartServer: noop }],
]

describe('ReconnectBanner tap targets (#9707)', () => {
  test(`${SELECTOR}: min-height and min-width are 44px and no height cap is declared`, () => {
    const bodies = rulesFor(SELECTOR)
    expect(bodies.length > 0, 'a rule names the banner-scoped button').toBe(true)
    expect(lastValue(bodies, 'min-height') === '44px', 'min-height is 44px').toBe(true)
    expect(lastValue(bodies, 'min-width') === '44px', 'min-width is 44px').toBe(true)
    expect(lastValue(bodies, 'height') === null, 'no height declared').toBe(true)
    expect(lastValue(bodies, 'max-height') === null, 'no max-height declared').toBe(true)
  })

  // #9708: the other Stop controls are full-size targets too, and stay so while disabled.
  for (const selector of ['.btn-interrupt', '.cr-interrupt-btn']) {
    test(`${selector}: min-height and min-width are 44px and no height cap is declared`, () => {
      const bodies = rulesFor(selector)
      expect(bodies.length > 0, `a rule names ${selector}`).toBe(true)
      expect(lastValue(bodies, 'min-height') === '44px', 'min-height is 44px').toBe(true)
      expect(lastValue(bodies, 'min-width') === '44px', 'min-width is 44px').toBe(true)
      expect(lastValue(bodies, 'height') === null, 'no height declared').toBe(true)
      expect(lastValue(bodies, 'max-height') === null, 'no max-height declared').toBe(true)
    })
  }

  for (const [name, props] of STATES) {
    test(`${name}: every button in the banner carries btn-retry`, () => {
      render(<ReconnectBanner {...props} />)
      const buttons = [...screen.getByTestId('reconnect-banner').querySelectorAll('button')]
      expect(buttons.length > 0, 'the banner rendered a button').toBe(true)
      expect(buttons.filter((b) => !b.classList.contains('btn-retry')).map((b) => b.textContent)).toEqual([])
      expect(screen.getByTestId('retry-button').closest('.reconnect-banner')).not.toBeNull()
    })
  }
})
