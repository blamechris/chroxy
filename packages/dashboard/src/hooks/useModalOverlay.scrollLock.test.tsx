import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { Modal } from '../components/Modal'
import { CommandPalette } from '../components/CommandPalette'
import { ShortcutHelp } from '../components/ShortcutHelp'
import { getModalOverlayCount } from './useModalOverlay'

afterEach(cleanup)

const onClose = vi.fn()
const locked = () => document.documentElement.classList.contains('modal-overlay-open')

function Stack({ modal = false, palette = false, help = false }) {
  return <>
    <Modal open={modal} onClose={onClose} title="Dialog"><p>Content</p></Modal>
    <CommandPalette isOpen={palette} onClose={onClose} commands={[]} />
    <ShortcutHelp isOpen={help} onClose={onClose} shortcuts={[]} />
  </>
}

describe('shared document scroll lock (#9831)', () => {
  it.each(['modal', 'palette', 'help'] as const)('%s holds the document class only while open', (overlay) => {
    const view = render(<Stack />)
    expect(locked()).toBe(false)
    view.rerender(<Stack {...{ [overlay]: true }} />)
    expect(locked()).toBe(true)
    view.rerender(<Stack />)
    expect(locked()).toBe(false)
  })

  it.each([true, false])('keeps the lock until the last overlay closes (palette first: %s)', (paletteFirst) => {
    const view = render(<Stack modal palette />)
    expect(getModalOverlayCount()).toBe(2)
    expect(locked()).toBe(true)
    view.rerender(<Stack modal={paletteFirst} palette={!paletteFirst} />)
    expect(getModalOverlayCount()).toBe(1)
    expect(locked()).toBe(true)
    view.rerender(<Stack />)
    expect(getModalOverlayCount()).toBe(0)
    expect(locked()).toBe(false)
  })

  it('cleans up the lock on StrictMode unmount and preserves unrelated document state', () => {
    document.documentElement.classList.add('other-feature')
    const before = document.documentElement.style.cssText
    try {
      const view = render(<StrictMode><Stack modal palette help /></StrictMode>)
      expect(getModalOverlayCount()).toBe(3)
      expect(locked()).toBe(true)
      view.unmount()
      expect(getModalOverlayCount()).toBe(0)
      expect(locked()).toBe(false)
      expect(document.documentElement.classList.contains('other-feature')).toBe(true)
      expect(document.documentElement.style.cssText).toBe(before)
    } finally {
      document.documentElement.classList.remove('other-feature')
    }
  })
})
