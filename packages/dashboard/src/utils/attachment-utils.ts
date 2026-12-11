/**
 * Attachment utilities — convert InputBar attachment types to WS wire format (#1304).
 */
import type { FileAttachment } from '../components/InputBar'
import { isDocumentAttachment, type MediaAttachment } from './attachment-intake'
// #6453 — canonical wire shape, single-sourced from the protocol schemas (was a
// loose local `WireAttachment` interface with a `[key: string]: string` index).
import type { Attachment } from '@chroxy/protocol'

/**
 * Convert file and image attachments to WebSocket wire format.
 * FileAttachment → file_ref, image → image, document → document (#6763).
 */
export function toWireAttachments(
  files?: FileAttachment[],
  images?: MediaAttachment[],
): Attachment[] {
  const result: Attachment[] = []

  if (files) {
    for (const f of files) {
      result.push({ type: 'file_ref', path: f.path, name: f.name })
    }
  }

  if (images) {
    for (const img of images) {
      if (isDocumentAttachment(img)) {
        result.push({ type: 'document', mediaType: img.mediaType, data: img.data, name: img.name })
        continue
      }
      result.push({ type: 'image', mediaType: img.mediaType, data: img.data, name: img.name })
    }
  }

  return result
}
