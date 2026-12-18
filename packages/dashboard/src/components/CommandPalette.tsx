/**
 * CommandPalette — searchable command list overlay with keyboard navigation.
 */
import { useState, useEffect, useRef, useMemo } from 'react'
import { useModalOverlay, getTopmostOverlay, consumeEscape, restoreFocusToTopmostOverlay, useFocusTrap, captureOpener, restoreOpener } from '../hooks/useModalOverlay'
import { formatShortcutKeys } from '../utils/platform'
import { isImeComposing } from '../utils/ime'

export interface Command {
  id: string
  name: string
  category: string
  shortcut?: string
  action: () => void
}

export interface CommandPaletteProps {
  commands: Command[]
  isOpen: boolean
  onClose: () => void
  mruList?: string[]
}

export function CommandPalette({ commands, isOpen, onClose, mruList }: CommandPaletteProps) {
  const { overlayRef, overlayProps } = useModalOverlay<HTMLDivElement>()
  const dialogRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  // Tab and Shift+Tab stay inside the dialog (#9775).
  useFocusTrap(isOpen, overlayRef, dialogRef)

  const filtered = useMemo(() => {
    if (!query) return commands
    const lower = query.toLowerCase()
    return commands.filter(c => c.name.toLowerCase().includes(lower))
  }, [commands, query])

  const grouped = useMemo(() => {
    const map = new Map<string, Command[]>()
    for (const cmd of filtered) {
      const list = map.get(cmd.category) || []
      list.push(cmd)
      map.set(cmd.category, list)
    }
    if (mruList && mruList.length > 0) {
      const mruRank = new Map(mruList.map((id, i) => [id, i]))
      for (const [, cmds] of map) {
        cmds.sort((a, b) => {
          const ra = mruRank.get(a.id)
          const rb = mruRank.get(b.id)
          if (ra !== undefined && rb !== undefined) return ra - rb
          if (ra !== undefined) return -1
          if (rb !== undefined) return 1
          return 0
        })
      }
    }
    return map
  }, [filtered, mruList])

  // Flat ordered list matching the visual render order (grouped + MRU-sorted)
  const flatItems = useMemo(() => {
    const items: Command[] = []
    for (const [, cmds] of grouped) {
      items.push(...cmds)
    }
    return items
  }, [grouped])

  useEffect(() => {
    if (isOpen) {
      setQuery('')
      setSelectedIndex(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [isOpen])

  // #9206 — when opened over a modal, remember what held focus and give it
  // back on close (Escape, action, backdrop). The capture happens during the
  // closed->open render because the palette's own `autoFocus` input takes focus
  // in the commit, before any effect could read the previous element. The
  // restore runs in the effect cleanup, after the palette's DOM is gone, so an
  // action that opened another modal has already placed focus and is left alone.
  const capturedRef = useRef(false)
  const underModalRef = useRef(false)
  const savedFocusRef = useRef<HTMLElement | null>(null)
  if (isOpen && !capturedRef.current) {
    capturedRef.current = true
    underModalRef.current = getTopmostOverlay() !== null
    // Recorded the same way as the shortcuts overlay and the Skills panel (#9775). Today the palette opens
    // from the keyboard only, where this is the focused element; the pointer fallback matters only if a
    // pointer entry point is ever added.
    savedFocusRef.current = captureOpener()
  }
  useEffect(() => {
    if (!isOpen) {
      capturedRef.current = false
      return
    }
    return () => {
      if (underModalRef.current) restoreFocusToTopmostOverlay(savedFocusRef.current)
      else restoreOpener(savedFocusRef.current)
    }
  }, [isOpen])

  useEffect(() => {
    setSelectedIndex(0)
  }, [query])

  if (!isOpen) return null

  const executeCommand = (cmd: Command) => {
    cmd.action()
    onClose()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // #8064 — don't let an IME composition's commit key (usually Enter) get
    // read as "run the highlighted command". `keyCode === 229` is the
    // Safari fallback for browsers that don't set `isComposing` reliably.
    if (isImeComposing(e)) return
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        if (flatItems.length > 0) setSelectedIndex(i => (i + 1) % flatItems.length)
        break
      case 'ArrowUp':
        e.preventDefault()
        if (flatItems.length > 0) setSelectedIndex(i => (i - 1 + flatItems.length) % flatItems.length)
        break
      case 'Enter':
        e.preventDefault()
        if (flatItems[selectedIndex]) {
          executeCommand(flatItems[selectedIndex])
        }
        break
      case 'Escape':
        e.preventDefault()
        consumeEscape(e.nativeEvent)
        onClose()
        break
    }
  }

  return (
    <div {...overlayProps} className="command-palette" data-testid="command-palette">
      <div
        className="command-palette-backdrop"
        data-testid="command-palette-backdrop"
        onClick={onClose}
      />
      <div ref={dialogRef} className="command-palette-dialog">
        <input
          ref={inputRef}
          className="command-palette-search"
          role="combobox"
          aria-expanded={true}
          aria-controls="command-palette-list"
          aria-autocomplete="list"
          placeholder="Type a command..."
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          autoFocus
        />
        <div id="command-palette-list" role="listbox" className="command-palette-list">
          {flatItems.length === 0 && (
            <div className="command-palette-empty">No matching commands</div>
          )}
          {Array.from(grouped.entries()).map(([category, cmds]) => (
            <div key={category} className="command-palette-group">
              <div className="command-palette-category">{category}</div>
              {cmds.map(cmd => {
                const idx = flatItems.indexOf(cmd)
                return (
                  <div
                    key={cmd.id}
                    role="option"
                    aria-selected={idx === selectedIndex}
                    className={`command-palette-item${idx === selectedIndex ? ' selected' : ''}`}
                    onClick={() => executeCommand(cmd)}
                  >
                    <span className="command-palette-item-name">{cmd.name}</span>
                    {cmd.shortcut && (
                      <span className="command-palette-item-shortcut">
                        {formatShortcutKeys(cmd.shortcut)}
                      </span>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
