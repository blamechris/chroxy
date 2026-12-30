/**
 * ImageThumbnail — small preview of a pasted/dropped image with remove button (#1289).
 */
import { displayFileName } from '../utils/document-utils'

export interface ImageThumbnailProps {
  data: string // base64
  mediaType: string
  name: string
  onRemove: () => void
}

export function ImageThumbnail({ data, mediaType, name, onRemove }: ImageThumbnailProps) {
  const label = displayFileName(name)
  return (
    <span className="image-thumbnail" data-testid="image-thumbnail" title={label}>
      <img
        src={`data:${mediaType};base64,${data}`}
        alt={label}
        className="thumbnail-img"
      />
      <button
        type="button"
        className="thumbnail-remove"
        onClick={onRemove}
        aria-label={`Remove ${label}`}
      >
        &times;
      </button>
    </span>
  )
}
