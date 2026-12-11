/**
 * #6763 — composer file intake: images and documents share one list, one count
 * limit and one byte budget; every refusal names its file and says why.
 */
import { describe, it, expect } from 'vitest'
import { InputSchema } from '@chroxy/protocol/schemas'
import {
  attachmentBytes,
  hasAttachableFile,
  isDocumentAttachment,
  processComposerFiles,
  trayRefusal,
  type MediaAttachment,
} from './attachment-intake'
import { MAX_ATTACHMENT_COUNT, MAX_DOCUMENT_SIZE, MAX_TOTAL_ATTACHMENT_BYTES } from './document-utils'
import { toWireAttachments } from './attachment-utils'
import { toMessageAttachments } from './attachment-preview'

const none = { existingCount: 0, existingBytes: 0 }

function fileOf(name: string, type: string, content: string | Uint8Array = 'hello'): File {
  return new File([content as BlobPart], name, { type })
}

/** A File whose reported size is `size` without allocating that many bytes. */
function sizedFile(name: string, type: string, size: number): File {
  const f = fileOf(name, type, 'x')
  Object.defineProperty(f, 'size', { value: size })
  return f
}

describe('processComposerFiles', () => {
  it('attaches a text document with its base64 content and decoded size', async () => {
    const { accepted, rejected } = await processComposerFiles([fileOf('notes.md', '', '# hi')], none)
    expect(rejected).toEqual([])
    expect(accepted).toHaveLength(1)
    const doc = accepted[0] as MediaAttachment
    expect(isDocumentAttachment(doc)).toBe(true)
    expect(doc).toMatchObject({ kind: 'document', mediaType: 'text/markdown', name: 'notes.md', size: 4 })
    expect((doc as { data: string }).data).toBe(btoa('# hi'))
  })

  it.each([
    ['a.pdf', 'application/pdf', 'application/pdf'],
    ['a.txt', '', 'text/plain'],
    ['a.csv', '', 'text/csv'],
    ['a.json', '', 'application/json'],
  ])('attaches %s as %s', async (name, type, expected) => {
    const { accepted, rejected } = await processComposerFiles([fileOf(name, type)], none)
    expect(rejected).toEqual([])
    expect(accepted[0]).toMatchObject({ kind: 'document', mediaType: expected })
  })

  it('keeps an image on the image pipeline', async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const { accepted, rejected } = await processComposerFiles([fileOf('shot.png', 'image/png', png)], none)
    expect(rejected).toEqual([])
    expect(accepted).toHaveLength(1)
    expect(isDocumentAttachment(accepted[0] as MediaAttachment)).toBe(false)
    expect(accepted[0]).toMatchObject({ type: 'image', mediaType: 'image/png', name: 'shot.png' })
  })

  it('refuses an unsupported type with the file name and the accepted kinds', async () => {
    const { accepted, rejected } = await processComposerFiles([fileOf('tool.exe', 'application/x-msdownload')], none)
    expect(accepted).toEqual([])
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toContain('tool.exe')
    expect(rejected[0]).toContain('unsupported file type')
    expect(rejected[0]).toContain('PDF')
  })

  it('refuses an unsupported image type (svg) instead of dropping it silently', async () => {
    const { accepted, rejected } = await processComposerFiles([fileOf('logo.svg', 'image/svg+xml', '<svg/>')], none)
    expect(accepted).toEqual([])
    expect(rejected[0]).toContain('logo.svg')
  })

  it('refuses an over-size document with the limit', async () => {
    const { accepted, rejected } = await processComposerFiles([sizedFile('big.pdf', 'application/pdf', MAX_DOCUMENT_SIZE + 1)], none)
    expect(accepted).toEqual([])
    expect(rejected[0]).toContain('big.pdf')
    expect(rejected[0]).toContain('too large')
    expect(rejected[0]).toContain('5 MB')
  })

  it('refuses a document of 5 MB less one byte and attaches the largest the server accepts', async () => {
    const edge = await processComposerFiles([sizedFile('edge.pdf', 'application/pdf', MAX_DOCUMENT_SIZE - 2)], none)
    expect(edge.rejected).toEqual([])
    expect(edge.accepted).toHaveLength(1)
    for (const size of [MAX_DOCUMENT_SIZE - 1, MAX_DOCUMENT_SIZE]) {
      const over = await processComposerFiles([sizedFile('edge.pdf', 'application/pdf', size)], none)
      expect(over.accepted).toEqual([])
      expect(over.rejected[0]).toContain('too large')
    }
  })

  it('names an empty file or folder as empty even when its name has no known extension', async () => {
    const { rejected } = await processComposerFiles([fileOf('some-folder', '', '')], none)
    expect(rejected[0]).toContain('some-folder')
    expect(rejected[0]).toContain('empty')
    expect(rejected[0]).not.toContain('unsupported')
  })

  it('shows a name without direction overrides in its message', async () => {
    const name = `report${String.fromCharCode(0x202e)}gnp.exe`
    const { rejected } = await processComposerFiles([fileOf(name, '')], none)
    expect(rejected[0]!.startsWith('reportgnp.exe:')).toBe(true)
    expect(rejected[0]!.includes(String.fromCharCode(0x202e))).toBe(false)
  })

  it('refuses a zero-byte file (also what a dropped folder looks like) without throwing', async () => {
    const { accepted, rejected } = await processComposerFiles([fileOf('empty.txt', 'text/plain', '')], none)
    expect(accepted).toEqual([])
    expect(rejected[0]).toContain('empty.txt')
    expect(rejected[0]).toContain('empty')
  })

  it('counts images and documents (and existing file refs) against one limit', async () => {
    const files = [
      fileOf('a.txt', 'text/plain'),
      fileOf('b.txt', 'text/plain'),
      fileOf('c.png', 'image/png', new Uint8Array([1, 2, 3])),
    ]
    const { accepted, rejected } = await processComposerFiles(files, { existingCount: MAX_ATTACHMENT_COUNT - 2, existingBytes: 0 })
    expect(accepted.map(a => a.name)).toEqual(['a.txt', 'b.txt'])
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toContain('c.png')
    expect(rejected[0]).toContain(`Limit is ${MAX_ATTACHMENT_COUNT}`)
  })

  it('attaches the good files of a mixed drop and lists each bad one', async () => {
    const files = [
      fileOf('ok.txt', 'text/plain'),
      fileOf('bad.exe', 'application/x-msdownload'),
      fileOf('empty.md', 'text/markdown', ''),
      fileOf('ok.json', 'application/json', '{}'),
    ]
    const { accepted, rejected } = await processComposerFiles(files, none)
    expect(accepted.map(a => a.name)).toEqual(['ok.txt', 'ok.json'])
    expect(rejected).toHaveLength(2)
    expect(rejected[0]).toContain('bad.exe')
    expect(rejected[1]).toContain('empty.md')
  })

  it('refuses a document that would push the message past the byte budget', async () => {
    const { accepted, rejected } = await processComposerFiles(
      [fileOf('late.txt', 'text/plain', 'twelve bytes')],
      { existingCount: 1, existingBytes: MAX_TOTAL_ATTACHMENT_BYTES - 5 },
    )
    expect(accepted).toEqual([])
    expect(rejected[0]).toContain('late.txt')
    expect(rejected[0]).toContain('too much attached')
  })

  it('truncates a very long file name in its message and keeps it as text', async () => {
    const name = `${'n'.repeat(300)}.exe`
    const { rejected } = await processComposerFiles([fileOf(name, '')], none)
    expect(rejected[0]!.length).toBeLessThan(250)
  })

  it('rejects only the file whose read fails and keeps the rest', async () => {
    const broken = fileOf('broken.txt', 'text/plain')
    Object.defineProperty(broken, 'slice', { value: () => { throw new Error('boom') } })
    const original = FileReader.prototype.readAsDataURL
    FileReader.prototype.readAsDataURL = function (this: FileReader, blob: Blob) {
      if (blob === broken) {
        queueMicrotask(() => this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>))
        return
      }
      return original.call(this, blob)
    }
    try {
      const { accepted, rejected } = await processComposerFiles([broken, fileOf('fine.txt', 'text/plain')], none)
      expect(accepted.map(a => a.name)).toEqual(['fine.txt'])
      expect(rejected[0]).toContain('broken.txt')
      expect(rejected[0]).toContain('failed to read')
    } finally {
      FileReader.prototype.readAsDataURL = original
    }
  })
})

describe('hasAttachableFile', () => {
  it('is true for an image or a supported document and false otherwise', () => {
    expect(hasAttachableFile([fileOf('a.png', 'image/png')])).toBe(true)
    expect(hasAttachableFile([fileOf('a.md', '')])).toBe(true)
    expect(hasAttachableFile([fileOf('a.exe', '')])).toBe(false)
    expect(hasAttachableFile([])).toBe(false)
  })
})

describe('trayRefusal', () => {
  const doc = (size: number): MediaAttachment => ({ kind: 'document', mediaType: 'text/plain', data: 'eA==', name: `big${String.fromCharCode(0x202e)}.txt`, size })

  it('allows an attachment that fits', () => {
    expect(trayRefusal(doc(10), 1, 0)).toBeNull()
  })

  it('refuses on count, counting what is already in the tray', () => {
    expect(trayRefusal(doc(10), MAX_ATTACHMENT_COUNT, 0)).toContain(`Limit is ${MAX_ATTACHMENT_COUNT}`)
  })

  it('refuses on bytes, naming the file without direction overrides', () => {
    const msg = trayRefusal(doc(10), 1, MAX_TOTAL_ATTACHMENT_BYTES - 5)
    expect(msg).toContain('too much attached')
    expect(msg!.startsWith('big.txt:')).toBe(true)
  })
})

describe('sent document shape', () => {
  it('builds the wire attachment the server and protocol schema accept', async () => {
    const { accepted } = await processComposerFiles([fileOf('data.csv', '', 'a,b\n1,2')], none)
    const wire = toWireAttachments(undefined, accepted)
    expect(wire).toEqual([{ type: 'document', mediaType: 'text/csv', data: btoa('a,b\n1,2'), name: 'data.csv' }])
    expect(InputSchema.safeParse({ type: 'input', data: 'hi', attachments: wire }).success).toBe(true)
  })

  it('previews a document as a name chip with no content or uri', async () => {
    const { accepted } = await processComposerFiles([fileOf('data.csv', '', 'a,b')], none)
    const [preview] = toMessageAttachments(accepted)
    expect(preview).toMatchObject({ type: 'document', uri: '', name: 'data.csv', mediaType: 'text/csv', size: 3 })
  })

  it('measures a document by its decoded size', async () => {
    const { accepted } = await processComposerFiles([fileOf('a.txt', 'text/plain', 'abcd')], none)
    // 4 bytes encode to 8 base64 characters, which the server counts as 6.
    expect(attachmentBytes(accepted[0] as MediaAttachment)).toBe(6)
  })
})
