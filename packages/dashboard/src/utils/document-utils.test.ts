/**
 * #6763 — document attachment validation: type by MIME and by extension, size,
 * empty files, file-name display.
 */
import { describe, it, expect } from 'vitest'
import {
  ALLOWED_DOCUMENT_TYPES,
  DOCUMENT_EXTENSION_TYPES,
  FILE_PICKER_ACCEPT,
  MAX_DOCUMENT_SIZE,
  displayFileName,
  formatByteSize,
  resolveDocumentMediaType,
  serverSeenSize,
  validateDocumentFile,
} from './document-utils'

describe('resolveDocumentMediaType', () => {
  it.each(ALLOWED_DOCUMENT_TYPES)('accepts the browser type %s as declared', (type) => {
    expect(resolveDocumentMediaType({ name: 'whatever.bin', type })).toBe(type)
  })

  it.each([
    ['notes.pdf', 'application/pdf'],
    ['notes.txt', 'text/plain'],
    ['notes.md', 'text/markdown'],
    ['notes.markdown', 'text/markdown'],
    ['data.csv', 'text/csv'],
    ['data.json', 'application/json'],
  ])('falls back to the extension when the browser type is empty: %s', (name, expected) => {
    expect(resolveDocumentMediaType({ name, type: '' })).toBe(expected)
  })

  it('falls back to the extension when the browser type is one the server would refuse', () => {
    // Some platforms report .csv as application/vnd.ms-excel, .md as text/x-markdown.
    expect(resolveDocumentMediaType({ name: 'a.csv', type: 'application/vnd.ms-excel' })).toBe('text/csv')
    expect(resolveDocumentMediaType({ name: 'a.md', type: 'text/x-markdown' })).toBe('text/markdown')
  })

  it('is case-insensitive for both the type and the extension and ignores type parameters', () => {
    expect(resolveDocumentMediaType({ name: 'A.MD', type: '' })).toBe('text/markdown')
    expect(resolveDocumentMediaType({ name: 'a', type: 'Text/Plain; charset=utf-8' })).toBe('text/plain')
  })

  it.each([
    ['photo.exe', ''],
    ['archive.zip', 'application/zip'],
    ['noext', ''],
    ['trailing.', ''],
    ['.hidden', ''],
    ['constructor', ''],
    ['x.constructor', ''],
    ['x.__proto__', ''],
  ])('returns null for %s (%s)', (name, type) => {
    expect(resolveDocumentMediaType({ name, type })).toBeNull()
  })

  it('only ever returns a type the server accepts', () => {
    for (const type of Object.values(DOCUMENT_EXTENSION_TYPES)) {
      expect(ALLOWED_DOCUMENT_TYPES as readonly string[]).toContain(type)
    }
  })
})

describe('validateDocumentFile', () => {
  it('accepts a supported file within the cap', () => {
    expect(validateDocumentFile({ name: 'a.md', type: '', size: 10 })).toEqual({ ok: true, mediaType: 'text/markdown' })
  })

  // The server estimates a size from the base64 length, which rounds a file up
  // to a multiple of 3 bytes; the largest file it accepts is MAX - 2. The same
  // pair of numbers is fed to the real validator in
  // packages/server/tests/dashboard-document-attachments.test.js.
  it('accepts the largest file the server accepts and refuses the next two sizes', () => {
    expect(validateDocumentFile({ name: 'a.pdf', type: 'application/pdf', size: MAX_DOCUMENT_SIZE - 2 }).ok).toBe(true)
    for (const size of [MAX_DOCUMENT_SIZE - 1, MAX_DOCUMENT_SIZE, MAX_DOCUMENT_SIZE + 1]) {
      const over = validateDocumentFile({ name: 'a.pdf', type: 'application/pdf', size })
      expect(over.ok, `size ${size}`).toBe(false)
      if (!over.ok) {
        expect(over.reason).toContain('too large')
        expect(over.reason).toContain('Limit is 5 MB')
      }
    }
  })

  it('refuses an unsupported type and names the accepted kinds', () => {
    const r = validateDocumentFile({ name: 'a.exe', type: 'application/x-msdownload', size: 10 })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.reason).toContain('unsupported file type')
      expect(r.reason).toContain('PDF')
      expect(r.reason).toContain('json')
    }
  })

  it('reports an empty file with no known extension as empty, not as an unsupported type', () => {
    const r = validateDocumentFile({ name: 'some-folder', type: '', size: 0 })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.reason).toContain('empty')
      expect(r.reason).not.toContain('unsupported')
    }
  })

  it('refuses a zero-byte file', () => {
    const r = validateDocumentFile({ name: 'a.txt', type: 'text/plain', size: 0 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('empty')
  })
})

describe('serverSeenSize', () => {
  it('rounds a size up to the multiple of 3 bytes the server estimates from base64', () => {
    expect(serverSeenSize(0)).toBe(0)
    expect(serverSeenSize(1)).toBe(3)
    expect(serverSeenSize(3)).toBe(3)
    expect(serverSeenSize(4)).toBe(6)
    expect(serverSeenSize(MAX_DOCUMENT_SIZE - 2)).toBe(MAX_DOCUMENT_SIZE - 2)
    expect(serverSeenSize(MAX_DOCUMENT_SIZE - 1)).toBe(MAX_DOCUMENT_SIZE + 1)
  })
})

describe('display helpers', () => {
  it('keeps whole characters on either side of the filename ellipsis boundary', () => {
    expect(displayFileName('a'.repeat(58) + '😀more.png')).toBe('a'.repeat(58) + '…')
    expect(displayFileName('a'.repeat(57) + '😀more.png')).toBe('a'.repeat(57) + '😀…')
    expect(displayFileName('a'.repeat(59) + '😀more.png')).toBe('a'.repeat(59) + '…')
  })

  it('leaves filenames at or below 60 UTF-16 units intact', () => {
    for (const name of ['😀.png', 'a'.repeat(60), 'a'.repeat(58) + '😀']) {
      expect(displayFileName(name)).toBe(name)
    }
  })

  it('truncates long names and strips control characters', () => {
    expect(displayFileName('x'.repeat(200)).length).toBeLessThanOrEqual(60)
    expect(displayFileName('a\nb\u0000c.txt')).toBe('a b c.txt')
    expect(displayFileName('')).toBe('file')
  })

  it('strips C1 controls and bidirectional marks so a name cannot display reversed', () => {
    const ch = (...codes: number[]) => String.fromCharCode(...codes)
    expect(displayFileName(`report${ch(0x202e)}gnp.exe`)).toBe('reportgnp.exe')
    expect(displayFileName(`a${ch(0x0085)}b${ch(0x009f)}c.txt`)).toBe('a b c.txt')
    for (const code of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(displayFileName(`x${ch(code)}y.txt`), `U+${code.toString(16)}`).toBe('xy.txt')
    }
  })

  it('formats sizes', () => {
    expect(formatByteSize(12)).toBe('12 B')
    expect(formatByteSize(2048)).toBe('2 KB')
    expect(formatByteSize(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  it('lists every accepted document type and extension in the picker filter', () => {
    const accept = FILE_PICKER_ACCEPT.split(',')
    for (const type of ALLOWED_DOCUMENT_TYPES) expect(accept).toContain(type)
    for (const ext of Object.keys(DOCUMENT_EXTENSION_TYPES)) expect(accept).toContain(`.${ext}`)
    expect(accept).toContain('image/png')
  })
})
