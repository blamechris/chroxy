/**
 * ShortcutHelp — keyboard shortcut help overlay.
 *
 * Triggered by pressing '?'. Shows all available shortcuts grouped by section.
 */
import { useEffect, useRef } from 'react'
import { useModalOverlay, isEscapeConsumed, useFocusTrap, getTabbables, captureOpener, restoreOpener } from '../hooks/useModalOverlay'

export interface ShortcutEntry {
  keys: string
  description: string
  section: string
}

export interface ShortcutHelpProps {
  isOpen: boolean
  onClose: () => void
  shortcuts: ShortcutEntry[]
}

export function ShortcutHelp({ isOpen, onClose, shortcuts }: ShortcutHelpProps) {
  const { overlayRef: backdropRef, overlayProps } = useModalOverlay<HTMLDivElement>()
  const panelRef = useRef<HTMLDivElement>(null)

  // aria-modal: Tab and Shift+Tab stay inside the panel (#9775).
  useFocusTrap(isOpen, backdropRef, panelRef)

  // Move focus into the panel on open and give it back to the opener on close.
  useEffect(() => {
    if (!isOpen) return
    const panel = panelRef.current
    if (!panel) return
    const opener = captureOpener()
    const first = getTabbables(panel)[0]
    if (first) {
      first.focus()
    } else {
      panel.setAttribute('tabindex', '-1')
      panel.focus()
    }
    return () => restoreOpener(opener, panel)
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isEscapeConsumed(e)) return
        const overlays = document.querySelectorAll('[data-modal-overlay]')
        if (overlays.length > 0 && overlays[overlays.length - 1] === backdropRef.current) {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [isOpen, onClose])

  if (!isOpen) return null

  // Group shortcuts by section
  const sections = new Map<string, ShortcutEntry[]>()
  for (const s of shortcuts) {
    const list = sections.get(s.section) || []
    list.push(s)
    sections.set(s.section, list)
  }

  return (
    <div {...overlayProps} className="shortcut-help-overlay" onClick={onClose}>
      <div
        ref={panelRef}
        className="shortcut-help-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcut-help-title"
        onClick={e => e.stopPropagation()}
      >
        <div className="shortcut-help-header">
          <h2 id="shortcut-help-title">Keyboard Shortcuts</h2>
          <button className="settings-close" onClick={onClose} aria-label="Close shortcuts" type="button">
            &times;
          </button>
        </div>
        <div className="shortcut-help-body">
          {[...sections.entries()].map(([section, entries]) => (
            <div key={section} className="shortcut-section">
              <h3>{section}</h3>
              <dl className="shortcut-list">
                {entries.map(entry => (
                  <div key={entry.keys} className="shortcut-row">
                    <dt><kbd>{entry.keys}</kbd></dt>
                    <dd>{entry.description}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
