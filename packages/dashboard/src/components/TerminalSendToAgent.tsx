/**
 * TerminalSendToAgent — the "Send to agent" control over a terminal (#8312).
 *
 * Shown only while the terminal has selected text. It is a button; when the
 * excerpt could go to several chat sessions it opens a small menu of them. It
 * only reports what the operator chose: adding the excerpt to a composer, and
 * everything that touches state, belongs to the caller. It writes nothing to any
 * PTY and sends no message.
 */
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { ExcerptCandidate, ExcerptTargets } from '../lib/terminal-excerpt'

export interface TerminalSendToAgentProps {
  targets: ExcerptTargets
  /** The menu of candidate sessions is open. */
  menuOpen: boolean
  onMenuOpenChange: (open: boolean) => void
  /** Send the selection to this session's composer. */
  onSend: (targetSessionId: string) => void
  /** A visible reason the last attempt added nothing, if any. */
  status: string | null
  /** The shortcut's display text, e.g. "Cmd+Shift+E". */
  shortcutLabel?: string
}

const NO_REASON_FALLBACK = 'No chat session is open'

export function TerminalSendToAgent({ targets, menuOpen, onMenuOpenChange, onSend, status, shortcutLabel }: TerminalSendToAgentProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const disabled = targets.kind === 'none'
  const reason = targets.kind === 'none' ? (targets.reason || NO_REASON_FALLBACK) : null
  const shortcutHint = shortcutLabel ? ` (${shortcutLabel})` : ''

  // Move focus into the menu when it opens so it is operable from the keyboard.
  useEffect(() => {
    if (!menuOpen) return
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
  }, [menuOpen])

  const click = () => {
    if (targets.kind === 'none') return
    if (targets.kind === 'own') {
      onSend(targets.sessionId)
      return
    }
    if (targets.candidates.length === 1) {
      onSend(targets.candidates[0]!.sessionId)
      return
    }
    onMenuOpenChange(!menuOpen)
  }

  const closeMenu = (restoreFocus: boolean) => {
    onMenuOpenChange(false)
    if (restoreFocus) buttonRef.current?.focus()
  }

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeMenu(true)
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])
    if (items.length === 0) return
    e.preventDefault()
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length
    items[next]!.focus()
  }

  const candidates: ExcerptCandidate[] = targets.kind === 'choose' ? targets.candidates : []

  return (
    <div className="terminal-send-to-agent" data-testid="terminal-send-to-agent">
      <button
        ref={buttonRef}
        type="button"
        className="terminal-send-to-agent-button"
        data-testid="terminal-send-to-agent-button"
        aria-label={`Send selection to agent${shortcutHint}`}
        title={reason ?? `Add the selected text to a chat composer${shortcutHint}`}
        aria-disabled={disabled ? 'true' : undefined}
        aria-haspopup={targets.kind === 'choose' && candidates.length > 1 ? 'menu' : undefined}
        aria-expanded={targets.kind === 'choose' && candidates.length > 1 ? menuOpen : undefined}
        onClick={click}
      >
        Send to agent
      </button>
      {menuOpen && targets.kind === 'choose' && candidates.length > 1 && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Send selection to which session"
          className="terminal-send-to-agent-menu"
          data-testid="terminal-send-to-agent-menu"
          onKeyDown={onMenuKeyDown}
        >
          {candidates.map(c => (
            <button
              key={c.sessionId}
              type="button"
              role="menuitem"
              className="terminal-send-to-agent-item"
              data-testid={`terminal-send-to-agent-item-${c.sessionId}`}
              onClick={() => onSend(c.sessionId)}
            >
              {c.name}
            </button>
          ))}
        </div>
      )}
      {(reason || status) && (
        <div
          role="status"
          className="terminal-send-to-agent-status"
          data-testid="terminal-send-to-agent-status"
        >
          {status ?? reason}
        </div>
      )}
    </div>
  )
}
