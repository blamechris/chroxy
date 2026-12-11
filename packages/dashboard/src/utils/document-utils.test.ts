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

  it('accepts a file of exactly the cap and refuses one byte more', () => {
    expect(validateDocumentFile({ name: 'a.pdf', type: 'application/pdf', size: MAX_DOCUMENT_SIZE }).ok).toBe(true)
    const over = validateDocumentFile({ name: 'a.pdf', type: 'application/pdf', size: MAX_DOCUMENT_SIZE + 1 })
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.reason).toContain('Limit is 5 MB')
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

  it('refuses a zero-byte file', () => {
    const r = validateDocumentFile({ name: 'a.txt', type: 'text/plain', size: 0 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('empty')
  })
})

describe('display helpers', () => {
  it('truncates long names and strips control characters', () => {
    expect(displayFileName('x'.repeat(200)).length).toBeLessThanOrEqual(60)
    expect(displayFileName('a\nb\u0000c.txt')).toBe('a b c.txt')
    expect(displayFileName('')).toBe('file')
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
