/**
 * #9775: the Keyboard Shortcuts overlay and the command palette keep Tab inside
 * (they are not built on Modal), and the Skills panel is a popover that closes on
 * Escape. Escape in any of them never reaches the composer's interrupt.
 *
 * jsdom does not move focus on Tab, so each Tab is checked two ways: the keydown
 * was prevented (the trap took over, so the browser's own move is cancelled) and
 * focus is where the trap put it. What only a real browser can confirm (the real
 * Tab order, the keydown order between React and document listeners) is the
 * coordinator's browser check.
 */
import { StrictMode, useState } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { ShortcutHelp } from './ShortcutHelp'
import { CommandPalette, type Command } from './CommandPalette'
import { SkillsPanel } from './SkillsPanel'
import { InputBar } from './InputBar'
import { useChatKeyboard } from '../hooks/useChatKeyboard'
import { focusComposer } from '../utils/focus-composer'
import type { ChatMessage } from '@chroxy/store-core'

afterEach(cleanup)

const shortcuts = [{ keys: 'Cmd+N', description: 'New session', section: 'Global' }]
const commands: Command[] = [
  { id: 'a', name: 'Alpha', category: 'Cat', action: vi.fn() },
  { id: 'b', name: 'Beta', category: 'Cat', action: vi.fn() },
]
const skills = [{ name: 'manual-1', activation: 'manual' as const, active: false }]

type Kind = 'shortcuts' | 'palette' | 'skills'

/** An opener button, the page behind it (a composer), and one overlay. */
function Page({ kind, onInterrupt = vi.fn(), onClose = vi.fn() }: { kind: Kind; onInterrupt?: () => void; onClose?: () => void }) {
  const [open, setOpen] = useState(false)
  const close = () => { onClose(); setOpen(false) }
  return (
    <div>
      <button type="button" data-testid="opener" onClick={() => setOpen(true)}>open</button>
      <InputBar onSend={vi.fn()} onInterrupt={onInterrupt} isStreaming />
      {kind === 'shortcuts' && <ShortcutHelp isOpen={open} onClose={close} shortcuts={shortcuts} />}
      {kind === 'palette' && <CommandPalette isOpen={open} onClose={close} commands={commands} />}
      {kind === 'skills' && open && (
        <SkillsPanel skills={skills} canToggle onActivate={vi.fn()} onDeactivate={vi.fn()} onClose={close} />
      )}
    </div>
  )
}

function openFrom(el: HTMLElement) {
  el.focus()
  fireEvent.click(el)
}

describe('Keyboard Shortcuts overlay keeps Tab inside (#9775)', () => {
  it('Tab from the last stop and Shift+Tab from the first stay inside', () => {
    render(
      <div>
        <button type="button">behind</button>
        <ShortcutHelp isOpen onClose={vi.fn()} shortcuts={shortcuts} />
      </div>,
    )
    const close = screen.getByLabelText('Close shortcuts')
    expect(document.activeElement).toBe(close)
    expect(fireEvent.keyDown(close, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(close)
    expect(fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(close)
  })

  it('a Tab pressed while focus is behind the overlay brings focus back inside', () => {
    render(
      <div>
        <button type="button">behind</button>
        <ShortcutHelp isOpen onClose={vi.fn()} shortcuts={shortcuts} />
      </div>,
    )
    screen.getByText('behind').focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByLabelText('Close shortcuts'))
  })

  it('returns focus to the control that opened it when it closes', () => {
    render(<Page kind="shortcuts" />)
    openFrom(screen.getByTestId('opener'))
    expect(document.activeElement).toBe(screen.getByLabelText('Close shortcuts'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('opener'))
  })
})

describe('command palette keeps Tab inside (#9775)', () => {
  it('Tab and Shift+Tab stay on the search input', async () => {
    render(
      <div>
        <button type="button">behind</button>
        <CommandPalette isOpen onClose={vi.fn()} commands={commands} />
      </div>,
    )
    const input = screen.getByRole('combobox')
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(input)
    expect(fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(input)
  })

  it('keeps its own keys: arrows move the selection, Enter runs it, Escape closes', async () => {
    const onClose = vi.fn()
    const run = vi.fn()
    const cmds: Command[] = [
      { id: 'a', name: 'Alpha', category: 'Cat', action: vi.fn() },
      { id: 'b', name: 'Beta', category: 'Cat', action: run },
    ]
    render(<CommandPalette isOpen onClose={onClose} commands={cmds} />)
    const input = screen.getByRole('combobox')
    await waitFor(() => expect(document.activeElement).toBe(input))
    const selected = () => screen.getAllByRole('option').findIndex(o => o.getAttribute('aria-selected') === 'true')
    expect(selected()).toBe(0)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(selected()).toBe(1)
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(run).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('returns focus to the control that opened it when it closes', async () => {
    render(<Page kind="palette" />)
    openFrom(screen.getByTestId('opener'))
    const input = screen.getByRole('combobox')
    await waitFor(() => expect(document.activeElement).toBe(input))
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('opener'))
  })
})

describe('command palette opened with the mouse (#9775)', () => {
  // Pins the component's contract for a pointer open. No control opens the palette with a
  // pointer today (the keyboard shortcut is its only opener), so this guards a future entry point.
  it('returns focus to the pressed control even when the browser did not focus it (WebKit)', async () => {
    render(<Page kind="palette" />)
    const opener = screen.getByTestId('opener')
    // No focus() call: WebKit does not focus a button on click.
    fireEvent.mouseDown(opener)
    fireEvent.click(opener)
    const input = screen.getByRole('combobox')
    await waitFor(() => expect(document.activeElement).toBe(input))
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(document.activeElement).toBe(opener)
  })
})

describe('Skills panel is a popover that closes on Escape (#9775)', () => {
  it('says what it is: a dialog that is not aria-modal', () => {
    render(<SkillsPanel skills={skills} onActivate={vi.fn()} onDeactivate={vi.fn()} onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBeNull()
  })

  it('moves focus in on open', () => {
    render(<Page kind="skills" />)
    openFrom(screen.getByTestId('opener'))
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
  })

  it('stays open through StrictMode effect cleanup and ref attachment (#9834)', () => {
    const onClose = vi.fn()
    render(<StrictMode><Page kind="skills" onClose={onClose} /></StrictMode>)
    openFrom(screen.getByTestId('opener'))
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes on Escape and returns focus to its opener', () => {
    const onClose = vi.fn()
    render(<Page kind="skills" onClose={onClose} />)
    openFrom(screen.getByTestId('opener'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('opener'))
  })

  it('a held Escape (auto-repeat) does not close it', () => {
    const onClose = vi.fn()
    render(<SkillsPanel skills={skills} onActivate={vi.fn()} onDeactivate={vi.fn()} onClose={onClose} />)
    fireEvent.keyDown(screen.getByTestId('skills-panel-close'), { key: 'Escape', repeat: true })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Tab off the last stop and Shift+Tab off the first close it, focus back on the opener', () => {
    render(<Page kind="skills" />)
    openFrom(screen.getByTestId('opener'))
    const stops = Array.from(screen.getByRole('dialog').querySelectorAll<HTMLElement>('button, input'))
    const last = stops[stops.length - 1]!
    last.focus()
    expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('opener'))

    openFrom(screen.getByTestId('opener'))
    const first = screen.getByRole('dialog').querySelector<HTMLElement>('button')!
    first.focus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes on an outside click without restoring focus before the clicked control receives it (#9834)', () => {
    render(<Page kind="skills" />)
    const opener = screen.getByTestId('opener')
    openFrom(opener)
    const composer = screen.getByRole('textbox')
    const restore = vi.spyOn(opener, 'focus')
    // mousedown precedes the browser's focus move. Closing here must not focus
    // the opener, even temporarily, while focus is still inside the panel.
    fireEvent.mouseDown(composer)
    act(() => composer.focus())
    fireEvent.click(composer)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(restore).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(composer)
    restore.mockRestore()
  })

  it('closes on an outside click even without a focus destination (WebKit/Safari, #9834)', () => {
    render(<Page kind="skills" />)
    const opener = screen.getByTestId('opener')
    openFrom(opener)
    const restore = vi.spyOn(opener, 'focus')
    // A click on non-focusable content can leave relatedTarget null and focus
    // on body. Dismissal must not depend on a focusin or steal focus back.
    fireEvent.mouseDown(document.body)
    fireEvent.focusOut(document.activeElement!, { relatedTarget: null })
    fireEvent.click(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(restore).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(opener)
    restore.mockRestore()
  })

  it('closes when a dashboard shortcut moves focus to the composer (#9834)', () => {
    const onClose = vi.fn()
    render(<Page kind="skills" onClose={onClose} />)
    openFrom(screen.getByTestId('opener'))
    // The same helper used by the dashboard's focus-composer shortcut.
    act(() => focusComposer())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByRole('textbox'))
  })

  it.each([false, true])('holds focus on the opener through Tab repeats until keyup (backwards=%s, #9834)', (shiftKey) => {
    render(<Page kind="skills" />)
    const opener = screen.getByTestId('opener')
    openFrom(opener)
    const edge = shiftKey ? screen.getByTestId('skills-panel-close') : screen.getByRole('checkbox')
    edge.focus()
    expect(fireEvent.keyDown(edge, { key: 'Tab', shiftKey })).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
    // jsdom has no default Tab move: cancellation proves a browser cannot
    // advance past the opener on subsequent auto-repeated keydowns.
    for (let i = 0; i < 3; i++) {
      expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey, repeat: true })).toBe(false)
      expect(document.activeElement).toBe(opener)
    }
    fireEvent.keyUp(opener, { key: 'Tab' })
    expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey })).toBe(true)
    expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey, repeat: true })).toBe(true)
  })

  it.each([false, true])('keeps absorbing held Tab when Shift is pressed after edge-close (backwards=%s, #9834)', (shiftKey) => {
    const onClose = vi.fn()
    render(<Page kind="skills" onClose={onClose} />)
    const opener = screen.getByTestId('opener')
    openFrom(opener)
    const edge = shiftKey ? screen.getByTestId('skills-panel-close') : screen.getByRole('checkbox')
    edge.focus()
    // Exit while holding Tab (or Shift+Tab at the first control).
    expect(fireEvent.keyDown(edge, { key: 'Tab', shiftKey })).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(opener)
    expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey, repeat: true })).toBe(false)

    // Tab stays down while Shift is pressed, or released and pressed again.
    if (shiftKey) fireEvent.keyUp(opener, { key: 'Shift' })
    expect(fireEvent.keyDown(opener, { key: 'Shift', shiftKey: true, repeat: false })).toBe(true)
    for (let i = 0; i < 3; i++) {
      expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey: true, repeat: true })).toBe(false)
      expect(document.activeElement).toBe(opener)
    }
    fireEvent.keyUp(opener, { key: 'Shift' })
    expect(fireEvent.keyDown(opener, { key: 'Tab', repeat: true })).toBe(false)
    fireEvent.keyUp(opener, { key: 'Tab' })
    expect(fireEvent.keyDown(opener, { key: 'Tab' })).toBe(true)
  })

  it.each([false, true])('lets a fresh Tab navigate from the opener even without a Tab keyup (backwards=%s, #9834)', (shiftKey) => {
    render(<Page kind="skills" />)
    const opener = screen.getByTestId('opener')
    openFrom(opener)
    const edge = shiftKey ? screen.getByTestId('skills-panel-close') : screen.getByRole('checkbox')
    edge.focus()
    fireEvent.keyDown(edge, { key: 'Tab', shiftKey })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
    expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey, repeat: true })).toBe(false)
    // A missed keyup must never leave the user stuck. jsdom does not perform
    // native Tab navigation, so an uncancelled keydown proves it can proceed.
    expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey, repeat: false })).toBe(true)
    expect(fireEvent.keyDown(opener, { key: 'Tab', shiftKey, repeat: true })).toBe(true)
  })

  it('Shift+Tab from the panel root (a click on its empty area) closes it; Tab from the root goes on to the first control', () => {
    const onClose = vi.fn()
    render(<SkillsPanel skills={skills} canToggle onActivate={vi.fn()} onDeactivate={vi.fn()} onClose={onClose} />)
    const root = screen.getByRole('dialog')
    root.focus()
    expect(fireEvent.keyDown(root, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(screen.getByTestId('skills-panel-close'))
    expect(onClose).not.toHaveBeenCalled()
    root.focus()
    expect(fireEvent.keyDown(root, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('moves focus itself on every Tab (the browser\'s own Tab is cancelled), closing only past either end', () => {
    const onClose = vi.fn()
    const many = [
      { name: 'm1', activation: 'manual' as const, active: false },
      { name: 'm2', activation: 'manual' as const, active: false },
    ]
    render(<SkillsPanel skills={many} canToggle onActivate={vi.fn()} onDeactivate={vi.fn()} onClose={onClose} />)
    const root = screen.getByRole('dialog')
    const [first, second, third] = [
      screen.getByTestId('skills-panel-close'),
      screen.getByTestId('skill-toggle-m1'),
      screen.getByTestId('skill-toggle-m2'),
    ]
    const press = (el: HTMLElement, shiftKey = false) => {
      el.focus()
      const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      el.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    // Tab from the root goes to the first stop.
    root.focus()
    expect(press(root)).toBe(true)
    expect(document.activeElement).toBe(first)
    // Tab from the first focuses the second, then the third; Shift+Tab walks back.
    expect(press(first)).toBe(true)
    expect(document.activeElement).toBe(second)
    expect(press(second)).toBe(true)
    expect(document.activeElement).toBe(third)
    expect(press(third, true)).toBe(true)
    expect(document.activeElement).toBe(second)
    expect(onClose).not.toHaveBeenCalled()
    // Past either end it closes.
    expect(press(first, true)).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(press(third)).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('Escape in an open overlay never interrupts a running turn (#9775)', () => {
  // The palette case is a regression guard: its autofocused input already took focus before #9775.
  it.each<Kind>(['shortcuts', 'palette', 'skills'])('%s: composer focused, overlay opened, Escape closes it and sends no interrupt', async (kind) => {
    const onInterrupt = vi.fn()
    render(<Page kind={kind} onInterrupt={onInterrupt} />)
    screen.getByRole('textbox').focus()
    fireEvent.click(screen.getByTestId('opener'))
    if (kind === 'palette') await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')))
    // The key lands on whatever holds focus now; with the overlay owning focus that is not the composer.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(onInterrupt).not.toHaveBeenCalled()
    expect(kind === 'palette' ? screen.queryByRole('combobox') : screen.queryByRole('dialog')).toBeNull()
  })
})

describe('Skills panel Escape is consumed so a waiting permission prompt is not denied (#9775)', () => {
  function WithPrompt({ send, onClose }: { send: (id: string, d: string) => void; onClose: () => void }) {
    const [open, setOpen] = useState(true)
    const prompt = { id: 'm1', type: 'prompt', tool: 'Bash', requestId: 'req-1', expiresAt: Date.now() + 60000 } as unknown as ChatMessage
    useChatKeyboard({
      storeMessages: [prompt],
      resolvedPermissions: undefined,
      sendPermissionResponse: send,
      activeSessionProvider: null,
      availableProviders: [],
      connected: true,
    })
    return open
      ? <SkillsPanel skills={skills} onActivate={vi.fn()} onDeactivate={vi.fn()} onClose={() => { onClose(); setOpen(false) }} />
      : null
  }

  it('Escape in the panel closes it and does not deny the prompt', () => {
    const send = vi.fn()
    const onClose = vi.fn()
    render(<WithPrompt send={send} onClose={onClose} />)
    fireEvent.keyDown(screen.getByTestId('skills-panel-close'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

  it('control: the same Escape outside the panel does deny the prompt', () => {
    const send = vi.fn()
    render(<WithPrompt send={send} onClose={vi.fn()} />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(send).toHaveBeenCalledWith('req-1', 'deny')
  })
})
