/**
 * DocumentChip — chip for a document attached from disk (#6763).
 *
 * Shows the file name and size with a remove button. The name is untrusted text
 * and is rendered as text only; the file's content is never rendered.
 */
import { displayFileName, formatByteSize } from '../utils/document-utils'

export interface DocumentChipProps {
  name: string
  size: number
  onRemove: () => void
}

export function DocumentChip({ name, size, onRemove }: DocumentChipProps) {
  const label = displayFileName(name)
  return (
    <span className="attachment-chip document-chip" data-testid="document-chip" title={label}>
      <span className="chip-filename" data-testid="chip-filename">{label}</span>
      <span className="chip-size" data-testid="chip-size">{formatByteSize(size)}</span>
      <button
        type="button"
        className="chip-remove"
        onClick={onRemove}
        aria-label={`Remove ${label}`}
      >
        &times;
      </button>
    </span>
  )
}
