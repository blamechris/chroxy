import type { MessageAttachment } from '@chroxy/store-core'
import type { FileAttachment } from '../components/InputBar'
import { isDocumentAttachment, type MediaAttachment } from './attachment-intake'

/**
 * #6632 — build the `MessageAttachment[]` for a sent user message's optimistic
 * transcript preview from the composer's pending attachments. Images carry
 * base64 → a `data:` URI thumbnail; files carry only a path/name → a document
 * chip. Ids are index-scoped (unique within the one message's list, which is
 * all React keys need).
 *
 * #6729 — prefer the composer's size-bounded `thumbnailDataUri` (a downscaled
 * `data:` URI, see `makeThumbnailDataUri`) as the preview `uri` so it survives
 * persistence: `stripLargeData` keeps small `data:` image URIs but strips
 * oversized ones. When no thumbnail was generated (off-DOM / oversized) the
 * full data URI is used and degrades to a filename chip on reload.
 */
export function toMessageAttachments(
  images?: MediaAttachment[],
  files?: FileAttachment[],
): MessageAttachment[] {
  const out: MessageAttachment[] = []
  ;(images ?? []).forEach((img, i) => {
    if (isDocumentAttachment(img)) {
      // #6763 — a document carries no previewable URI; the transcript shows a
      // name chip (the content is never rendered back).
      out.push({ id: `doc-up-${i}`, type: 'document', uri: '', name: img.name, mediaType: img.mediaType, size: img.size })
      return
    }
    out.push({
      id: `img-${i}`,
      type: 'image',
      uri: img.thumbnailDataUri ?? `data:${img.mediaType};base64,${img.data}`,
      name: img.name,
      mediaType: img.mediaType,
      size: img.data.length,
    })
  })
  ;(files ?? []).forEach((f, i) => {
    out.push({ id: `doc-${i}`, type: 'document', uri: f.path, name: f.name, mediaType: '', size: 0 })
  })
  return out
}

const RENDERABLE_IMAGE_SCHEME = /^(data:image\/|blob:|https:\/\/)/i

/**
 * Whether an image attachment's `uri` can safely render as an `<img>`: a
 * renderable image scheme (`data:image/…`, `blob:`, `https:`) — which also
 * excludes the persistence `'[data stripped]'` sentinel that `stripLargeData`
 * writes for a resumed session. When false the caller falls back to a filename
 * chip so a resumed message shows WHAT was attached instead of a broken image.
 * Doubles as a scheme allowlist (no `javascript:`/`http:` fetch from a peer uri).
 */
export function isRenderableImageUri(uri: string | null | undefined): boolean {
  return typeof uri === 'string' && RENDERABLE_IMAGE_SCHEME.test(uri.trim())
}
