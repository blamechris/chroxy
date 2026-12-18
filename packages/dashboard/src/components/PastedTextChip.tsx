/**
 * PastedTextChip — composer chip for a collapsed large paste (#3797).
 *
 * Sits in the attachment-chip row above the textarea, alongside file and
 * image chips. The chip is a non-interactive container; the "View" and
 * "×" actions are explicit `<button>` elements so we don't nest
 * interactive controls inside another interactive control (#3798 review).
 */
import type { CSSProperties } from 'react'

export interface PastedTextChipProps {
  id: number
  lineCount: number
  charCount: number
  /**
   * #8312 — an excerpt from a terminal ("name · capture time") rather than a
   * plain paste. When set the chip shows it in place of the paste label.
   */
  label?: string
  /**
   * #6975 — what the label names: a resource an MCP server provided. Shown as
   * "MCP resource", never as a terminal excerpt. Plain text throughout.
   */
  source?: 'mcp-resource'
  /** #8312 — advisory: the text looks like it contains a credential. Never blocks sending. */
  secretWarning?: boolean
  onInspect: (id: number) => void
  onRemove: (id: number) => void
}

const chipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
}

const viewButtonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  background: 'transparent',
  border: 'none',
  padding: 0,
  font: 'inherit',
  color: 'inherit',
  cursor: 'pointer',
}

const removeButtonStyle: CSSProperties = {
  background: 'none',
  border: 'none',
  padding: '0 4px',
  cursor: 'pointer',
  color: 'inherit',
  font: 'inherit',
  lineHeight: 1,
}

export function PastedTextChip({ id, lineCount, charCount, label: excerptLabel, source, secretWarning, onInspect, onRemove }: PastedTextChipProps) {
  const size = lineCount > 1 ? `${lineCount} lines` : `${charCount} chars`
  const isResource = source === 'mcp-resource' && !!excerptLabel
  const label = isResource
    ? `MCP resource #${id} · ${excerptLabel} · ${size}`
    : excerptLabel
      ? `Terminal excerpt #${id} · ${excerptLabel} · ${size}`
      : `Pasted text #${id} · ${size}`

  return (
    <span
      className="attachment-chip pasted-text-chip"
      data-testid={`pasted-text-chip-${id}`}
      style={chipStyle}
    >
      <button
        type="button"
        style={viewButtonStyle}
        data-testid={`pasted-text-chip-view-${id}`}
        aria-label={isResource ? `View MCP resource #${id}` : excerptLabel ? `View terminal excerpt #${id}` : `View pasted text #${id}`}
        onClick={() => onInspect(id)}
      >
        <span aria-hidden="true">{isResource ? '🔌' : excerptLabel ? '⌨' : '📋'}</span>
        <span>{label}</span>
      </button>
      {secretWarning && (
        <span
          role="status"
          className="pasted-text-chip-warning"
          data-testid={`pasted-text-chip-warning-${id}`}
          title="This text looks like it contains a secret (a key, token or password). It is sent as it is; remove the excerpt if you do not want that."
        >
          ⚠ may contain a secret
        </span>
      )}
      <button
        type="button"
        style={removeButtonStyle}
        aria-label={`Remove ${label}`}
        data-testid={`pasted-text-chip-remove-${id}`}
        onClick={() => onRemove(id)}
      >
        ×
      </button>
    </span>
  )
}
