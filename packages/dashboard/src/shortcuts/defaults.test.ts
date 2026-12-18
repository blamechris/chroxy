/**
 * Defaults registry sanity tests.
 *
 * These guard the contents of DEFAULT_SHORTCUTS — specifically the
 * "non-global" entries that exist purely to surface a feature's
 * keyboard shortcut in the cheat sheet / Settings UI without wiring
 * the registry into a side-effect dispatcher.
 *
 * #4949 — SessionBar's keyboard reorder ladder (Shift+Space to lift,
 * Arrow Left/Right to step) shipped in #4945 but was undiscoverable.
 * The registry entry lives under a `sessionbar` scope so it appears
 * in the cheat sheet but does NOT trigger the global keydown ladder
 * (which would swallow Shift+Space everywhere via preventDefault).
 */
import { describe, it, expect } from 'vitest'
import { DEFAULT_SHORTCUTS } from './defaults'
import { createShortcutRegistry } from './registry'
import { buildShortcutEntries } from './buildShortcutEntries'

describe('DEFAULT_SHORTCUTS', () => {
  describe('#4949 sessionbar reorder lift entry', () => {
    const entry = DEFAULT_SHORTCUTS.find(s => s.id === 'session.reorder.lift')

    it('exists in the registry', () => {
      expect(entry, 'missing session.reorder.lift entry — see #4949').toBeDefined()
    })

    it('binds to Shift+Space by default (matches SessionBar.tsx)', () => {
      expect(entry?.defaultBinding.toLowerCase()).toMatch(/shift\+space/)
    })

    it('uses sessionbar scope so the global ladder does not swallow it', () => {
      // If this were `global`, useShortcutDispatch.ts would call
      // preventDefault() on every Shift+Space outside text inputs.
      // The SessionBar handles the combo internally on focused tabs.
      expect(entry?.scope).toBe('sessionbar')
    })

    it('lands in the session category so the cheat sheet groups it under "Session"', () => {
      expect(entry?.category).toBe('session')
    })
  })

  // #8084 — Shift+Tab (and plain Tab) must never be a global shortcut's
  // default binding. Reverse/forward focus navigation is a platform
  // convention every focusable control outside a text input relies on;
  // a global default on either combo would silently swallow it via the
  // dispatcher's unconditional preventDefault() (useShortcutDispatch.ts).
  // This is a REGISTRY-LEVEL guard so a future shortcut can't reintroduce
  // the exact defect this issue fixed (the previous `session.togglePlanMode`
  // default was `shift+tab`).
  describe('no default binding is Shift+Tab or plain Tab (#8084)', () => {
    it('no DEFAULT_SHORTCUTS entry defaults to shift+tab', () => {
      const offenders = DEFAULT_SHORTCUTS.filter(s => s.defaultBinding.toLowerCase() === 'shift+tab')
      expect(offenders.map(s => s.id)).toEqual([])
    })

    it('no DEFAULT_SHORTCUTS entry defaults to plain tab', () => {
      const offenders = DEFAULT_SHORTCUTS.filter(s => s.defaultBinding.toLowerCase() === 'tab')
      expect(offenders.map(s => s.id)).toEqual([])
    })

    it('session.togglePlanMode now defaults to Shift+Alt+P', () => {
      const entry = DEFAULT_SHORTCUTS.find(s => s.id === 'session.togglePlanMode')
      expect(entry, 'missing session.togglePlanMode entry').toBeDefined()
      expect(entry?.defaultBinding.toLowerCase()).toBe('shift+alt+p')
    })

    it('session.togglePlanMode default does not collide with any other global default', () => {
      const target = DEFAULT_SHORTCUTS.find(s => s.id === 'session.togglePlanMode')!
      const collisions = DEFAULT_SHORTCUTS.filter(
        s => s.id !== target.id
          && s.scope === target.scope
          && s.defaultBinding.toLowerCase() === target.defaultBinding.toLowerCase(),
      )
      expect(collisions.map(s => s.id)).toEqual([])
    })
  })

  // #9774 — Delete on a focused session tab closes it; the key is listed in
  // the overlay next to the other tab keys.
  describe('#9774 session tab close key', () => {
    it('is a sessionbar-scoped Delete entry in the session category', () => {
      const entry = DEFAULT_SHORTCUTS.find(s => s.id === 'session.tab.closeKey')
      expect(entry, 'missing session.tab.closeKey entry — see #9774').toBeDefined()
      expect(entry?.defaultBinding.toLowerCase()).toBe('delete')
      expect(entry?.scope).toBe('sessionbar')
      expect(entry?.category).toBe('session')
    })

    it('shows up in the cheat sheet under Session', () => {
      const registry = createShortcutRegistry(DEFAULT_SHORTCUTS)
      const rows = buildShortcutEntries(registry, true, true)
      const row = rows.find(r => r.keys === 'Delete' && /close the focused session tab \(fn\+delete on a mac laptop/i.test(r.description))
      expect(row, 'overlay row for Delete missing').toBeDefined()
      expect(row?.section).toBe('Session')
    })
  })

  describe('device.pairQr entry (pair-a-device QR shortcut)', () => {
    const entry = DEFAULT_SHORTCUTS.find(s => s.id === 'device.pairQr')

    it('exists in the registry', () => {
      expect(entry, 'missing device.pairQr entry').toBeDefined()
    })

    it('binds to Cmd+Shift+L by default (NOT Cmd+Shift+Q, which macOS reserves for Log Out)', () => {
      expect(entry?.defaultBinding.toLowerCase()).toBe('cmd+shift+l')
    })

    it('is a global shortcut so the dispatch ladder routes it', () => {
      expect(entry?.scope).toBe('global')
    })

    it('groups under navigation (with the palette / settings / quick-open entries)', () => {
      expect(entry?.category).toBe('navigation')
    })
  })

  // #8312 — Send to agent. The chord must not collide with another global
  // shortcut (the registry would shadow one of them) and must be listed in the
  // cheat sheet like every other registry entry.
  describe('terminal.sendSelection entry (#8312)', () => {
    const entry = DEFAULT_SHORTCUTS.find(s => s.id === 'terminal.sendSelection')

    it('exists, global, bound to Cmd/Ctrl+Shift+E', () => {
      expect(entry, 'missing terminal.sendSelection entry').toBeDefined()
      expect(entry?.scope).toBe('global')
      expect(entry?.defaultBinding).toBe('cmd+shift+e')
    })

    it('shares its default chord with no other global shortcut', () => {
      const same = DEFAULT_SHORTCUTS.filter(
        s => s.scope === 'global' && s.id !== entry?.id && s.defaultBinding.toLowerCase() === entry?.defaultBinding,
      )
      expect(same.map(s => s.id)).toEqual([])
    })

    it('shows up in the cheat sheet', () => {
      const registry = createShortcutRegistry(DEFAULT_SHORTCUTS)
      const rows = buildShortcutEntries(registry, true, true)
      expect(rows.some(r => /terminal selection/i.test(r.description))).toBe(true)
    })
  })
})
