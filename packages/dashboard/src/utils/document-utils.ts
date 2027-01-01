/**
 * Document attachment utilities for the composer (#6763).
 *
 * Mirrors the server's attachment contract (`packages/server/src/handler-utils.js`:
 * `ALLOWED_DOC_TYPES`, `MAX_DOCUMENT_SIZE`, `MAX_ATTACHMENT_COUNT`). The dashboard
 * keeps its own copy because the server is plain JS behind a built protocol
 * `dist`; `document-utils.parity.test.ts` reads the server's and the mobile app's
 * constants and fails in BOTH directions when any of them drifts.
 */

/** The document media types the server accepts (`ALLOWED_DOC_TYPES`). */
export const ALLOWED_DOCUMENT_TYPES = [
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
] as const

export type AllowedDocumentType = typeof ALLOWED_DOCUMENT_TYPES[number]

/**
 * Browsers often report an empty (or generic) `type` for `.md`, `.csv` and
 * sometimes `.json`, so the extension decides when the browser's type is not one
 * the server accepts. Keys are exactly the server's accepted document types.
 */
export const DOCUMENT_EXTENSION_TYPES: Readonly<Record<string, AllowedDocumentType>> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
}

/** Decoded size cap for one document (server `MAX_DOCUMENT_SIZE`). */
export const MAX_DOCUMENT_SIZE = 5 * 1024 * 1024 // 5MB
/** Attachments per message, counting file refs, images and documents (server `MAX_ATTACHMENT_COUNT`). */
export const MAX_ATTACHMENT_COUNT = 5
/**
 * Decoded bytes of images + documents in one message.
 *
 * The server's WebSocket frame limit defaults to 10MB (`DEFAULT_MAX_PAYLOAD_BYTES`)
 * and an encrypted frame is ~16/9 of the decoded bytes (base64 inside the JSON,
 * base64 again inside the secretbox envelope). One 5MB document fits; five of them
 * (what the per-file caps alone would allow) would close the socket. The cap is the
 * largest single document so the per-file limit stays reachable.
 */
export const MAX_TOTAL_ATTACHMENT_BYTES = MAX_DOCUMENT_SIZE

/**
 * The size the server will see for a file of `bytes` bytes. The server does not
 * decode an attachment: it estimates `ceil(base64Length * 3 / 4)`, and base64
 * pads to a multiple of 3 bytes, so the estimate is up to 2 bytes above the real
 * size. Every cap and budget here uses this, so a file the dashboard accepts is
 * one the server accepts (`dashboard-document-attachments.test.js` pins the pair).
 */
export function serverSeenSize(bytes: number): number {
  const base64Length = Math.ceil(bytes / 3) * 4
  return Math.ceil(base64Length * 3 / 4)
}

/** Human-readable list of the accepted kinds, for rejection messages. */
export const ACCEPTED_KINDS_TEXT = 'images (jpeg, png, gif, webp), PDF, txt, md, csv, json'

/** Maximum UTF-16 units in a displayed file name, including the ellipsis. */
const MAX_NAME_CHARS = 60

/**
 * File names are untrusted text: bound their length, drop control characters
 * (C0, DEL, C1) and the bidirectional marks and overrides, so a name cannot
 * display reversed. Written with escapes on purpose: no raw control or bidi
 * characters belong in the source.
 */
export function displayFileName(name: string): string {
  const clean = (name || 'file')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim() || 'file'
  if (clean.length <= MAX_NAME_CHARS) return clean
  let end = MAX_NAME_CHARS - 1
  // Back up if the last retained unit starts a surrogate pair.
  if (clean.codePointAt(end - 1)! > 0xffff) end--
  return `${clean.slice(0, end)}…`
}

/** "1.2 MB" / "340 KB" / "12 B". */
export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot < 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toLowerCase()
}

/**
 * Decide a file's document media type: the browser's `type` when the server
 * accepts it, otherwise the extension's, otherwise `null` (not an accepted
 * document). Never returns a type the server would refuse.
 */
export function resolveDocumentMediaType(file: { name: string; type: string }): AllowedDocumentType | null {
  const declared = (file.type || '').toLowerCase().split(';', 1)[0]!.trim()
  if ((ALLOWED_DOCUMENT_TYPES as readonly string[]).includes(declared)) {
    return declared as AllowedDocumentType
  }
  const ext = extensionOf(file.name || '')
  if (ext && Object.prototype.hasOwnProperty.call(DOCUMENT_EXTENSION_TYPES, ext)) {
    return DOCUMENT_EXTENSION_TYPES[ext] ?? null
  }
  return null
}

/** A document ready to send: same wire shape as the mobile app's `pickDocument`. */
export interface DocumentAttachment {
  kind: 'document'
  mediaType: string
  data: string // base64
  name: string
  /** Decoded size in bytes (for the chip). */
  size: number
}

/**
 * Validate a single document file. Returns the resolved media type, or a
 * plain-text rejection reason (without the file name; the caller prefixes it).
 */
export function validateDocumentFile(
  file: { name: string; type: string; size: number },
): { ok: true; mediaType: AllowedDocumentType } | { ok: false; reason: string } {
  // Empty first: a dropped folder has no known extension, and "empty" is the
  // truer answer for it than "unsupported file type".
  if (file.size === 0) {
    return { ok: false, reason: 'empty file (or a folder).' }
  }
  const mediaType = resolveDocumentMediaType(file)
  if (!mediaType) {
    return { ok: false, reason: `unsupported file type. Accepted: ${ACCEPTED_KINDS_TEXT}.` }
  }
  if (serverSeenSize(file.size) > MAX_DOCUMENT_SIZE) {
    return {
      ok: false,
      reason: `too large (${formatByteSize(file.size)}). Limit is ${MAX_DOCUMENT_SIZE / (1024 * 1024)} MB per document.`,
    }
  }
  return { ok: true, mediaType }
}

/** The native picker's `accept` filter: every accepted image and document type, by MIME and extension. */
export const FILE_PICKER_ACCEPT = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  ...ALLOWED_DOCUMENT_TYPES,
  ...Object.keys(DOCUMENT_EXTENSION_TYPES).map(ext => `.${ext}`),
].join(',')
