/**
 * Composer file intake (#6763): the one path every picked, pasted or dropped
 * file takes into the attachment tray. Images keep their existing pipeline
 * (`processImageFiles`); everything else is validated as a document. Images and
 * documents share one list, one count limit and one byte budget.
 */
import type { ImageAttachment } from '../components/InputBar'
import {
  ALLOWED_IMAGE_TYPES,
  fileToBase64,
  processImageFiles,
  type AllowedImageType,
} from './image-utils'
import {
  MAX_ATTACHMENT_COUNT,
  MAX_TOTAL_ATTACHMENT_BYTES,
  displayFileName,
  formatByteSize,
  serverSeenSize,
  validateDocumentFile,
  type DocumentAttachment,
} from './document-utils'

/** What the composer's attachment tray holds besides `@`-mention file refs. */
export type MediaAttachment = ImageAttachment | DocumentAttachment

export function isDocumentAttachment(att: MediaAttachment): att is DocumentAttachment {
  return (att as DocumentAttachment).kind === 'document'
}

/** Bytes of an attachment already in the tray, as the server will count them. */
export function attachmentBytes(att: MediaAttachment): number {
  return isDocumentAttachment(att) ? serverSeenSize(att.size) : Math.ceil(att.data.length * 3 / 4)
}

/**
 * Why `att` cannot join a tray that already holds `existingCount` attachments
 * (counting `@` file refs) and `existingBytes` bytes, or null when it fits. The
 * one append-time check, shared by the composer's attach path and the desktop
 * paste shortcut.
 */
export function trayRefusal(att: MediaAttachment, existingCount: number, existingBytes: number): string | null {
  const label = displayFileName(att.name)
  if (existingCount >= MAX_ATTACHMENT_COUNT) return countMessage(label)
  if (existingBytes + attachmentBytes(att) > MAX_TOTAL_ATTACHMENT_BYTES) return budgetMessage(label)
  return null
}

export interface IntakeContext {
  /** Attachments already in the composer, counting `@`-mention file refs. */
  existingCount: number
  /** Decoded bytes of images + documents already in the composer. */
  existingBytes: number
  /**
   * Called synchronously as each file is accepted, so the caller can stage it
   * without waiting for the rest of a batch (an image stages one read after the
   * paste, as it did before documents existed).
   */
  onAccept?: (att: MediaAttachment) => void
}

export interface IntakeResult {
  accepted: MediaAttachment[]
  /** Plain-text rejection lines, one per refused file, each naming the file. */
  rejected: string[]
}

function isImageFile(file: File): boolean {
  return ALLOWED_IMAGE_TYPES.includes(file.type as AllowedImageType)
}

/**
 * Whether any of these files is something the composer would attach. Paste uses
 * it to decide if the clipboard's files are ours to handle (otherwise the paste
 * falls through to plain text handling unchanged).
 */
export function hasAttachableFile(files: ArrayLike<File>): boolean {
  return Array.from(files).some(f => isImageFile(f) || validateDocumentFile(f).ok)
}

export async function processComposerFiles(files: File[], ctx: IntakeContext): Promise<IntakeResult> {
  const accepted: MediaAttachment[] = []
  const rejected: string[] = []
  let count = ctx.existingCount
  let bytes = ctx.existingBytes

  for (const file of files) {
    const label = displayFileName(file.name)
    if (count >= MAX_ATTACHMENT_COUNT) {
      rejected.push(countMessage(label))
      continue
    }

    if (isImageFile(file)) {
      const result = await processImageFiles([file], 1)
      if (result.rejected.length > 0 || result.accepted.length === 0) {
        rejected.push(result.rejected[0] ?? `${label}: failed to read file.`)
        continue
      }
      const img = result.accepted[0]!
      const size = Math.ceil(img.data.length * 3 / 4)
      if (bytes + size > MAX_TOTAL_ATTACHMENT_BYTES) {
        rejected.push(budgetMessage(label))
        continue
      }
      accepted.push(img)
      ctx.onAccept?.(img)
      count += 1
      bytes += size
      continue
    }

    const verdict = validateDocumentFile(file)
    if (!verdict.ok) {
      rejected.push(`${label}: ${verdict.reason}`)
      continue
    }
    const seen = serverSeenSize(file.size)
    if (bytes + seen > MAX_TOTAL_ATTACHMENT_BYTES) {
      rejected.push(budgetMessage(label))
      continue
    }
    try {
      const data = await fileToBase64(file)
      if (!data) throw new Error('empty read')
      const doc: DocumentAttachment = { kind: 'document', mediaType: verdict.mediaType, data, name: file.name, size: file.size }
      accepted.push(doc)
      ctx.onAccept?.(doc)
      count += 1
      bytes += seen
    } catch {
      rejected.push(`${label}: failed to read file.`)
    }
  }

  return { accepted, rejected }
}

function countMessage(label: string): string {
  return `${label}: too many attachments. Limit is ${MAX_ATTACHMENT_COUNT} per message.`
}

function budgetMessage(label: string): string {
  return `${label}: too much attached already. A message can carry at most ${formatByteSize(MAX_TOTAL_ATTACHMENT_BYTES)} of files.`
}
