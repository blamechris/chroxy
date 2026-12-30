/**
 * HeaderOverflowMenu unit tests (#4974).
 *
 * The component collapses Skills / Copy transcript / Settings behind a
 * single "⋯" trigger so the right zone of #header no longer overlaps
 * the model-selector chevron in header-center at narrow desktop widths.
 *
 * These tests pin the wiring contract:
 *   1. The trigger renders with an accessible label + aria-haspopup.
 *   2. The popover is closed by default.
 *   3. Clicking the trigger reveals the rows; the row count + order
 *      matches the input `items[]`.
 *   4. Items with a falsy `onClick` are filtered out (capability gate).
 *   5. Clicking a row fires its handler and dismisses the menu.
 *   6. Escape dismisses the menu and returns focus to the trigger.
 *   7. Outside-click dismisses the menu (capturing-phase mousedown so
 *      we close before any sibling button handler fires).
 */
import { useRef, useState } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { HeaderOverflowMenu, type HeaderOverflowItem } from './HeaderOverflowMenu'
import { consumeEscape } from '../hooks/useModalOverlay'

afterEach(cleanup)

describe('HeaderOverflowMenu (#4974)', () => {
  const baseItems = [
    { id: 'skills', label: 'Skills', icon: 'S', onClick: vi.fn() },
    { id: 'copy', label: 'Copy', icon: 'C', onClick: vi.fn() },
    { id: 'settings', label: 'Settings', icon: 'G', onClick: vi.fn() },
  ]

  it('renders an accessible trigger with aria-haspopup="menu" and starts closed', () => {
    render(<HeaderOverflowMenu items={baseItems} />)
    const trigger = screen.getByTestId('header-overflow-trigger')
    expect(trigger).toBeInTheDocument()
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('aria-label')).toBeTruthy()
    // Popover is not in the DOM until the trigger is clicked.
    expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
  })

  it('opens the popover on trigger click and renders all 3 collapsed items', () => {
    render(<HeaderOverflowMenu items={baseItems} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const menu = screen.getByTestId('header-overflow-menu')
    expect(menu).toBeInTheDocument()
    expect(menu.getAttribute('role')).toBe('menu')
    // All 3 tertiary actions are visible inside the dropdown.
    expect(screen.getByTestId('header-overflow-item-skills')).toBeInTheDocument()
    expect(screen.getByTestId('header-overflow-item-copy')).toBeInTheDocument()
    expect(screen.getByTestId('header-overflow-item-settings')).toBeInTheDocument()
    // aria-expanded flips to true once open.
    expect(
      screen.getByTestId('header-overflow-trigger').getAttribute('aria-expanded'),
    ).toBe('true')
  })

  it('filters out items whose onClick is falsy (capability gate)', () => {
    const itemsWithGate = [
      { id: 'skills', label: 'Skills', onClick: vi.fn() },
      { id: 'copy', label: 'Copy' }, // no onClick — should not render
      { id: 'settings', label: 'Settings', onClick: vi.fn() },
    ]
    render(<HeaderOverflowMenu items={itemsWithGate} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByTestId('header-overflow-item-skills')).toBeInTheDocument()
    expect(screen.queryByTestId('header-overflow-item-copy')).not.toBeInTheDocument()
    expect(screen.getByTestId('header-overflow-item-settings')).toBeInTheDocument()
  })

  it('does not render the trigger at all when every item is gated out', () => {
    const allGated = [
      { id: 'skills', label: 'Skills' },
      { id: 'copy', label: 'Copy' },
    ]
    render(<HeaderOverflowMenu items={allGated} />)
    expect(screen.queryByTestId('header-overflow-trigger')).not.toBeInTheDocument()
  })

  it('fires the item handler and dismisses the menu on click', () => {
    const onSkills = vi.fn()
    const items = [{ id: 'skills', label: 'Skills', onClick: onSkills }]
    render(<HeaderOverflowMenu items={items} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    fireEvent.click(screen.getByTestId('header-overflow-item-skills'))
    expect(onSkills).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
  })

  it('dismisses on Escape', () => {
    render(<HeaderOverflowMenu items={baseItems} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByTestId('header-overflow-menu')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
  })

  it('stays open when an overlay already consumed the Escape (#9639)', () => {
    render(<HeaderOverflowMenu items={baseItems} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    consumeEscape(ev)
    act(() => { document.dispatchEvent(ev) })
    expect(screen.getByTestId('header-overflow-menu')).toBeInTheDocument()
  })

  it('dismisses on outside click (capturing-phase mousedown)', () => {
    render(
      <div>
        <button data-testid="outside-btn">outside</button>
        <HeaderOverflowMenu items={baseItems} />
      </div>,
    )
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByTestId('header-overflow-menu')).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByTestId('outside-btn'))
    expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
  })

  it('Enter and Space on a menu item activate its handler', () => {
    const onSkills = vi.fn()
    const items = [{ id: 'skills', label: 'Skills', onClick: onSkills }]
    render(<HeaderOverflowMenu items={items} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const row = screen.getByTestId('header-overflow-item-skills')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(onSkills).toHaveBeenCalledTimes(1)
    // Re-open and try Space — should also activate.
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const row2 = screen.getByTestId('header-overflow-item-skills')
    fireEvent.keyDown(row2, { key: ' ' })
    expect(onSkills).toHaveBeenCalledTimes(2)
  })

  // #4980 — full WAI-ARIA Authoring Practices menu keyboard pattern. The
  // same acceptance set already pinned for SessionContextMenu (#4248) now
  // applies here too.
  describe('WAI-ARIA keyboard navigation (#4980)', () => {
    it('moves initial focus into the first menu item when the menu opens', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const firstItem = screen.getByTestId('header-overflow-item-skills')
      expect(document.activeElement).toBe(firstItem)
    })

    it('uses roving tabindex — only the focused item is tabIndex=0', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const first = screen.getByTestId('header-overflow-item-skills')
      const second = screen.getByTestId('header-overflow-item-copy')
      const third = screen.getByTestId('header-overflow-item-settings')
      expect(first.tabIndex).toBe(0)
      expect(second.tabIndex).toBe(-1)
      expect(third.tabIndex).toBe(-1)
    })

    it('ArrowDown moves focus to the next item with wrap-around', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const first = screen.getByTestId('header-overflow-item-skills')
      const second = screen.getByTestId('header-overflow-item-copy')
      const third = screen.getByTestId('header-overflow-item-settings')
      fireEvent.keyDown(first, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(second)
      expect(second.tabIndex).toBe(0)
      fireEvent.keyDown(second, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(third)
      // Wrap from last → first
      fireEvent.keyDown(third, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(first)
    })

    it('ArrowUp moves focus to the previous item with wrap-around', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const first = screen.getByTestId('header-overflow-item-skills')
      const third = screen.getByTestId('header-overflow-item-settings')
      // Wrap from first → last
      fireEvent.keyDown(first, { key: 'ArrowUp' })
      expect(document.activeElement).toBe(third)
    })

    it('Home jumps focus to the first item', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const first = screen.getByTestId('header-overflow-item-skills')
      const third = screen.getByTestId('header-overflow-item-settings')
      fireEvent.keyDown(first, { key: 'End' })
      expect(document.activeElement).toBe(third)
      fireEvent.keyDown(third, { key: 'Home' })
      expect(document.activeElement).toBe(first)
    })

    it('End jumps focus to the last item', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const first = screen.getByTestId('header-overflow-item-skills')
      const third = screen.getByTestId('header-overflow-item-settings')
      fireEvent.keyDown(first, { key: 'End' })
      expect(document.activeElement).toBe(third)
    })

    it('Escape returns focus to the trigger', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      const trigger = screen.getByTestId('header-overflow-trigger')
      fireEvent.click(trigger)
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(document.activeElement).toBe(trigger)
    })

    it('returns focus to the trigger after item activation (so Tab continues into the next header control)', () => {
      const onSkills = vi.fn()
      const items = [{ id: 'skills', label: 'Skills', onClick: onSkills }]
      render(<HeaderOverflowMenu items={items} />)
      const trigger = screen.getByTestId('header-overflow-trigger')
      fireEvent.click(trigger)
      const row = screen.getByTestId('header-overflow-item-skills')
      fireEvent.keyDown(row, { key: 'Enter' })
      expect(document.activeElement).toBe(trigger)
    })

    it('returns focus to the trigger after outside-click dismissal', () => {
      render(
        <div>
          <button data-testid="outside-btn">outside</button>
          <HeaderOverflowMenu items={baseItems} />
        </div>,
      )
      const trigger = screen.getByTestId('header-overflow-trigger')
      fireEvent.click(trigger)
      fireEvent.mouseDown(screen.getByTestId('outside-btn'))
      expect(document.activeElement).toBe(trigger)
    })

    // PR #4996 review feedback — focus restore must converge through a
    // single cleanup branch so the window.blur dismiss path doesn't
    // silently skip it.
    it('returns focus to the trigger when the menu is dismissed via window blur', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      const trigger = screen.getByTestId('header-overflow-trigger')
      fireEvent.click(trigger)
      expect(screen.getByTestId('header-overflow-menu')).toBeInTheDocument()
      // Simulate the window-level blur dismiss (e.g. user switches apps
      // or clicks into devtools). The focus-restore cleanup must still
      // fire for this branch.
      fireEvent.blur(window)
      expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
      expect(document.activeElement).toBe(trigger)
    })

    // PR #4996 review feedback — when visibleItems shrinks while open
    // (e.g. App.tsx gates Copy Transcript on viewMode), focusedIndex
    // must clamp so a) some <li> still has tabIndex={0}, b) the
    // focus-sync effect doesn't read a null ref.
    it('clamps focusedIndex when items shrink while the menu is open', () => {
      // Wrapper lets the test mutate the items prop after opening the
      // menu — mirrors the real-world App.tsx case where a parent
      // re-renders with fewer items mid-interaction.
      function Wrapper({ initialItems }: { initialItems: HeaderOverflowItem[] }) {
        const [items, setItems] = useState(initialItems)
        return (
          <div>
            <button
              data-testid="shrink-btn"
              onClick={() => setItems(items.slice(0, 1))}
            >
              shrink
            </button>
            <HeaderOverflowMenu items={items} />
          </div>
        )
      }
      const items: HeaderOverflowItem[] = [
        { id: 'skills', label: 'Skills', onClick: vi.fn() },
        { id: 'copy', label: 'Copy', onClick: vi.fn() },
        { id: 'settings', label: 'Settings', onClick: vi.fn() },
      ]
      render(<Wrapper initialItems={items} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      // Move focus to the last item so focusedIndex=2.
      const first = screen.getByTestId('header-overflow-item-skills')
      fireEvent.keyDown(first, { key: 'End' })
      const last = screen.getByTestId('header-overflow-item-settings')
      expect(last.tabIndex).toBe(0)
      // Shrink to 1 item — focusedIndex (2) is now out of range.
      act(() => {
        fireEvent.click(screen.getByTestId('shrink-btn'))
      })
      // After clamp: the single remaining item must hold tabIndex={0}
      // (the index has been clamped to 0, which is the only valid slot).
      const onlyRemaining = screen.getByTestId('header-overflow-item-skills')
      expect(onlyRemaining.tabIndex).toBe(0)
    })

    it('wires aria-controls between trigger and menu', () => {
      render(<HeaderOverflowMenu items={baseItems} />)
      const trigger = screen.getByTestId('header-overflow-trigger')
      const ariaControls = trigger.getAttribute('aria-controls')
      expect(ariaControls).toBeTruthy()
      fireEvent.click(trigger)
      const menu = screen.getByTestId('header-overflow-menu')
      expect(menu.getAttribute('id')).toBe(ariaControls)
    })
  })

  // #5062 — New Session is now a regular overflow-menu item (was a
  // standalone `chrome-new-session-btn` in the header-right zone). The
  // component itself is generic — these tests pin the contract that the
  // App.tsx integration relies on: an item with id `new-session` fires
  // its handler when clicked and closes the menu, just like every other
  // row.
  describe('New Session menu item (#5062)', () => {
    it('renders a new-session row when supplied and fires its handler on click', () => {
      const onNewSession = vi.fn()
      const items: HeaderOverflowItem[] = [
        {
          id: 'new-session',
          label: 'New Session',
          icon: '+',
          title: 'New session (Cmd+N)',
          onClick: onNewSession,
        },
        { id: 'settings', label: 'Settings', onClick: vi.fn() },
      ]
      render(<HeaderOverflowMenu items={items} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const row = screen.getByTestId('header-overflow-item-new-session')
      expect(row).toBeInTheDocument()
      // Title attribute survives onto the <li> so the shortcut hint is
      // discoverable on hover.
      expect(row.getAttribute('title')).toMatch(/New session/)
      expect(row.textContent).toMatch(/New Session/)
      fireEvent.click(row)
      expect(onNewSession).toHaveBeenCalledTimes(1)
      // Activation dismisses the menu (same contract as every other row).
      expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
    })
  })

  // #6006 — operator panic button. App.tsx passes `onRevokeToken` only when the
  // server advertises the `tokenRevoke` capability (auth on + primary token), so
  // the row's presence is purely a function of a truthy onClick. Pin both: it
  // renders + fires when supplied, and is filtered out when undefined (gated).
  describe('Revoke token menu item (#6006)', () => {
    it('renders the revoke-token row when supplied and fires its handler on click', () => {
      const onRevoke = vi.fn()
      const items: HeaderOverflowItem[] = [
        { id: 'settings', label: 'Settings', onClick: vi.fn() },
        {
          id: 'revoke-token',
          label: 'Revoke token',
          icon: '\u{1F6D1}',
          title: 'Immediately revoke the API token (severs shells, forces re-auth)',
          onClick: onRevoke,
        },
      ]
      render(<HeaderOverflowMenu items={items} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      const row = screen.getByTestId('header-overflow-item-revoke-token')
      expect(row).toBeInTheDocument()
      expect(row.textContent).toMatch(/Revoke token/)
      fireEvent.click(row)
      expect(onRevoke).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
    })

    it('omits the revoke-token row when onClick is undefined (capability-gated for non-primary / --no-auth)', () => {
      const items: HeaderOverflowItem[] = [
        { id: 'settings', label: 'Settings', onClick: vi.fn() },
        { id: 'revoke-token', label: 'Revoke token', onClick: undefined },
      ]
      render(<HeaderOverflowMenu items={items} />)
      fireEvent.click(screen.getByTestId('header-overflow-trigger'))
      expect(screen.queryByTestId('header-overflow-item-revoke-token')).not.toBeInTheDocument()
      expect(screen.getByTestId('header-overflow-item-settings')).toBeInTheDocument()
    })
  })
})

// #8629: header controls that did not fit their column are offered from the menu.
describe('HeaderOverflowMenu controls section (#8629)', () => {
  const items = [{ id: 'skills', label: 'Skills', onClick: vi.fn() }]

  it('renders the controls in a labelled group under the items, and leaves the item keyboard pattern alone', () => {
    render(<HeaderOverflowMenu items={items} hasControls controlsLabel="Moved controls" controls={() => <select aria-label="Thinking level"><option>Low</option></select>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const group = screen.getByRole('group', { name: 'Moved controls' })
    expect(group.querySelector('select')).not.toBeNull()
    // An ARIA menu holds only menuitems: the group is a sibling of the list inside
    // the popover, never a descendant of the role=menu element.
    const menu = screen.getByRole('menu')
    expect(menu.contains(group)).toBe(false)
    expect(menu.parentElement).toBe(group.parentElement)
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(document.activeElement).toBe(screen.getByTestId('header-overflow-item-skills'))
  })

  it('names the group "More header controls" by default', () => {
    render(<HeaderOverflowMenu items={items} hasControls controls={() => <button type="button">moved</button>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByRole('group', { name: 'More header controls' })).toBeInTheDocument()
  })

  it('a mousedown inside the controls group does not dismiss the menu', () => {
    render(<HeaderOverflowMenu items={items} hasControls controls={() => <button type="button">moved</button>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    fireEvent.mouseDown(screen.getByText('moved'))
    expect(screen.getByTestId('header-overflow-menu')).toBeInTheDocument()
  })

  it('arrow keys still move through the items with a controls group present', () => {
    render(<HeaderOverflowMenu items={[{ id: 'a', label: 'A', onClick: vi.fn() }, { id: 'b', label: 'B', onClick: vi.fn() }]} hasControls controls={() => <button type="button">moved</button>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    fireEvent.keyDown(screen.getByTestId('header-overflow-item-a'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByTestId('header-overflow-item-b'))
  })

  it('keeps the trigger when every action is gated off but a control moved here', () => {
    render(<HeaderOverflowMenu items={[{ id: 'x', label: 'X' }]} hasControls controls={() => <button type="button">moved</button>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByText('moved')).toBeInTheDocument()
  })

  it('opens settings as a dialog, focuses the first control and restores focus on Escape (#10134)', () => {
    render(<HeaderOverflowMenu items={[]} hasControls testIdPrefix="header-settings" triggerLabel="More session settings" controls={() => <select aria-label="Thinking level"><option>High</option></select>} />)
    const trigger = screen.getByRole('button', { name: 'More session settings' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'More header controls' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    expect(trigger).toHaveAttribute('aria-controls', dialog.id)
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Thinking level' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(trigger)
  })

  it('closes settings when they fit inline again and does not reopen on the next collapse (#10134)', () => {
    const props = { items: [], controls: () => <button type="button">moved</button> }
    const { rerender } = render(<HeaderOverflowMenu {...props} hasControls />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    rerender(<HeaderOverflowMenu {...props} hasControls={false} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    rerender(<HeaderOverflowMenu {...props} hasControls />)
    expect(screen.getByTestId('header-overflow-trigger')).toHaveAttribute('aria-expanded', 'false')
  })

  function ReflowSettings({ collapsed }: { collapsed: string[] }) {
    const inlineRef = useRef<HTMLDivElement>(null)
    const setting = (kind: string) => <select key={kind} data-kind={kind} aria-label={kind}><option>Default</option></select>
    return <>
      <button type="button">Outside</button>
      <button type="button">Outside B</button>
      <div ref={inlineRef}>
        {['permission', 'thinking'].map(kind => <div key={kind} hidden={collapsed.includes(kind)}>{setting(kind)}</div>)}
      </div>
      <HeaderOverflowMenu items={[]} hasControls={collapsed.length > 0} inlineControlsRef={inlineRef}
        controls={() => collapsed.map(setting)} />
    </>
  }

  it('keeps focus in the dialog when the focused setting returns inline during partial reflow (#10134)', () => {
    const { rerender } = render(<ReflowSettings collapsed={['permission', 'thinking']} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'permission' }))
    rerender(<ReflowSettings collapsed={['thinking']} />)
    const remaining = screen.getByRole('combobox', { name: 'thinking' })
    expect(document.activeElement).toBe(remaining)
    expect(screen.getByRole('dialog')).toContainElement(remaining)
  })

  it('focuses the corresponding inline setting when all settings return inline (#10134)', () => {
    const { rerender } = render(<ReflowSettings collapsed={['permission', 'thinking']} />)
    // A mouse click need not focus the trigger (e.g. Safari). The old outside
    // focus snapshot must not override the inline destination during auto-close.
    screen.getByRole('button', { name: 'Outside' }).focus()
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    screen.getByRole('combobox', { name: 'thinking' }).focus()
    rerender(<ReflowSettings collapsed={[]} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'thinking' }))
  })

  it('focuses a surviving setting when the focused setting unmounts during partial reflow', () => {
    const { rerender } = render(<ReflowSettings collapsed={['permission', 'thinking']} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const thinking = screen.getByRole('combobox', { name: 'thinking' })
    thinking.focus()
    rerender(<ReflowSettings collapsed={['permission']} />)
    expect(thinking.isConnected).toBe(false)
    const remaining = screen.getByRole('combobox', { name: 'permission' })
    expect(screen.getByRole('dialog')).toContainElement(remaining)
    expect(document.activeElement).toBe(remaining)
  })

  it('does not reclaim focus moved outside the dialog before reflow', () => {
    const { rerender } = render(<ReflowSettings collapsed={['permission', 'thinking']} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const outside = screen.getByRole('button', { name: 'Outside' })
    outside.focus()
    rerender(<ReflowSettings collapsed={['thinking']} />)
    expect(document.activeElement).toBe(outside)
  })

  it('keeps the current outside focus through full reflow instead of restoring the opening snapshot', () => {
    const { rerender } = render(<ReflowSettings collapsed={['permission', 'thinking']} />)
    const openingOutside = screen.getByRole('button', { name: 'Outside' })
    const currentOutside = screen.getByRole('button', { name: 'Outside B' })
    openingOutside.focus()
    // Safari can open the dialog without focusing the trigger.
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'permission' }))
    currentOutside.focus()
    rerender(<ReflowSettings collapsed={[]} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByTestId('header-overflow-trigger')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(currentOutside)
  })

  function ReadOnlyReflowSettings({ collapsed, interactive = false }: { collapsed: boolean; interactive?: boolean }) {
    const inlineRef = useRef<HTMLDivElement>(null)
    return <>
      <div ref={inlineRef} data-testid="inline-settings" hidden={collapsed}>
        <span>Provider model</span>
        {interactive && <>
          <button type="button" disabled>Disabled</button>
          <button type="button" hidden>Hidden</button>
          <button type="button" data-kind="permission">Permission</button>
          <button type="button">Unkeyed setting</button>
        </>}
      </div>
      <HeaderOverflowMenu items={[]} hasControls={collapsed} inlineControlsRef={inlineRef}
        controls={() => <span>Provider model</span>} />
    </>
  }

  it('focuses the connected inline settings container when a read-only dialog disappears on full reflow', () => {
    const { rerender } = render(<ReadOnlyReflowSettings collapsed />)
    const trigger = screen.getByTestId('header-overflow-trigger')
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('tabindex', '-1')
    expect(document.activeElement).toBe(dialog)
    rerender(<ReadOnlyReflowSettings collapsed={false} />)
    expect(dialog.isConnected).toBe(false)
    expect(trigger.isConnected).toBe(false)
    const inlineSettings = screen.getByTestId('inline-settings')
    expect(inlineSettings.isConnected).toBe(true)
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(inlineSettings)
  })

  it('uses the first enabled inline control when the focused dialog has no setting kind', () => {
    const { rerender } = render(<ReadOnlyReflowSettings collapsed interactive />)
    screen.getByTestId('header-overflow-trigger').focus()
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(document.activeElement).toBe(screen.getByRole('dialog'))
    rerender(<ReadOnlyReflowSettings collapsed={false} interactive />)
    const permission = screen.getByRole('button', { name: 'Permission' })
    expect(permission.isConnected).toBe(true)
    expect(document.activeElement).toBe(permission)
  })

  it('focuses a read-only settings dialog with no interactive controls', () => {
    render(<HeaderOverflowMenu items={[]} hasControls controls={() => <span>Provider model</span>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('tabindex', '-1')
    expect(document.activeElement).toBe(dialog)
  })

  it('skips disabled controls and controls hidden by attributes or styles when focusing', () => {
    render(<HeaderOverflowMenu items={[]} hasControls controls={() => <>
      <select disabled aria-label="Disabled"><option>Default</option></select>
      <fieldset disabled><button type="button">Disabled by fieldset</button></fieldset>
      <div hidden><button type="button">Hidden ancestor</button></div>
      <button type="button" hidden>Hidden</button>
      <div style={{ display: 'none' }}><button type="button">Display none</button></div>
      <div style={{ visibility: 'hidden' }}><button type="button">Invisible</button></div>
      <button type="button">Available</button>
    </>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Available' }))
  })

  it('focuses the dialog when every interactive control is disabled or hidden', () => {
    render(<HeaderOverflowMenu items={[]} hasControls controls={() => <>
      <button type="button" disabled>Disabled</button>
      <button type="button" hidden>Hidden</button>
    </>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(document.activeElement).toBe(screen.getByRole('dialog'))
  })

  it('still renders nothing with no actions and no controls', () => {
    const { container } = render(<HeaderOverflowMenu items={[{ id: 'x', label: 'X' }]} controls={() => <button type="button">moved</button>} />)
    expect(container.firstChild).toBeNull()
  })

  it('gives the controls a way to dismiss the menu', () => {
    render(<HeaderOverflowMenu items={items} hasControls controls={({ close }) => <button type="button" onClick={close}>moved</button>} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    fireEvent.click(screen.getByText('moved'))
    expect(screen.queryByTestId('header-overflow-menu')).not.toBeInTheDocument()
  })
})

// #9420: the measured max-height follows the trigger when it moves with no window resize.
describe('HeaderOverflowMenu popover bound (#9420)', () => {
  const items = [{ id: 'skills', label: 'Skills', onClick: vi.fn() }]
  const realObserver = globalThis.ResizeObserver
  const realHeight = window.innerHeight

  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = []
    observed: Element[] = []
    disconnected = false
    constructor(public callback: () => void) { FakeResizeObserver.instances.push(this) }
    observe(el: Element) { this.observed.push(el) }
    unobserve() {}
    disconnect() { this.disconnected = true }
  }

  function installFake() {
    FakeResizeObserver.instances = []
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
  }
  function setTriggerBottom(bottom: number) {
    const trigger = screen.getByTestId('header-overflow-trigger')
    trigger.getBoundingClientRect = () => ({ bottom, top: bottom - 30, left: 0, right: 30, width: 30, height: 30, x: 0, y: bottom - 30, toJSON: () => ({}) })
  }
  const inHeader = () => (
    <header>
      <div className="header-main"><HeaderOverflowMenu items={items} /></div>
    </header>
  )

  afterEach(() => {
    globalThis.ResizeObserver = realObserver
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: realHeight })
  })

  it('bounds the menu to the room under the trigger, with no floor taller than that room', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 })
    render(inHeader())
    setTriggerBottom(250)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    // 300 - 250 - 6 (gap) - 8 (air) = 36: a floor of 120 would end the menu past the window edge.
    expect(screen.getByTestId('header-overflow-popover').style.maxHeight).toBe('36px')
  })

  it('re-measures when the header row changes size, and follows the trigger', () => {
    installFake()
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    render(inHeader())
    setTriggerBottom(60)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByTestId('header-overflow-popover').style.maxHeight).toBe('726px')
    const observer = FakeResizeObserver.instances[0]!
    expect(observer.observed).toEqual([document.querySelector('.header-main')])
    // The right group wraps: the trigger lands lower; the window is still 800px tall.
    setTriggerBottom(200)
    act(() => observer.callback())
    expect(screen.getByTestId('header-overflow-popover').style.maxHeight).toBe('586px')
  })

  it('stops observing when the menu closes and when it unmounts open', () => {
    installFake()
    const { unmount } = render(inHeader())
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const first = FakeResizeObserver.instances[0]!
    expect(first.disconnected).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(first.disconnected).toBe(true)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    const second = FakeResizeObserver.instances[1]!
    expect(second.disconnected).toBe(false)
    unmount()
    expect(second.disconnected).toBe(true)
  })

  it('observes nothing, and still opens, with no header row around it or no ResizeObserver', () => {
    installFake()
    const { unmount } = render(<HeaderOverflowMenu items={items} />)
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(FakeResizeObserver.instances).toHaveLength(0)
    expect(screen.getByTestId('header-overflow-menu')).toBeInTheDocument()
    unmount()
    // @ts-expect-error no layout engine at all
    delete globalThis.ResizeObserver
    render(inHeader())
    fireEvent.click(screen.getByTestId('header-overflow-trigger'))
    expect(screen.getByTestId('header-overflow-menu')).toBeInTheDocument()
  })
})
