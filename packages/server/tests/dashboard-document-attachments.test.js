/**
 * #6763 — the dashboard composer sends `document` attachments. This pins the
 * server's side of that contract: the exact wire shape the dashboard builds is
 * accepted by the real validator for every type the dashboard offers, and the
 * dashboard's copy of the constants still equals the server's (both directions).
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  validateAttachments,
  ALLOWED_DOC_TYPES,
  ALLOWED_IMAGE_TYPES,
  MAX_ATTACHMENT_COUNT,
  MAX_DOCUMENT_SIZE,
} from '../src/handler-utils.js'
import { buildContentBlocks } from '../src/content-blocks.js'

const here = dirname(fileURLToPath(import.meta.url))
const dashboardUtils = readFileSync(join(here, '../../dashboard/src/utils/document-utils.ts'), 'utf8')

function dashboardList(name) {
  const m = new RegExp(`${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(dashboardUtils)
  assert.ok(m, `could not find ${name} in the dashboard`)
  const list = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
  assert.ok(list.length > 0, `${name} is empty in the dashboard`)
  return list
}

/** What the dashboard's toWireAttachments produces for a document. */
function wireDocument(mediaType, text) {
  return { type: 'document', mediaType, data: Buffer.from(text).toString('base64'), name: 'doc' }
}

describe('dashboard document attachments', () => {
  for (const mediaType of ALLOWED_DOC_TYPES) {
    it(`validateAttachments accepts a ${mediaType} document in the dashboard's wire shape`, () => {
      assert.equal(validateAttachments([wireDocument(mediaType, 'x')]), null)
    })
  }

  it('refuses a document type the dashboard does not offer', () => {
    assert.match(validateAttachments([wireDocument('application/zip', 'x')]), /document mediaType/)
  })

  it('counts a document against the same limit as images', () => {
    const six = Array.from({ length: MAX_ATTACHMENT_COUNT + 1 }, () => wireDocument('text/plain', 'x'))
    assert.match(validateAttachments(six), /too many attachments/)
  })

  it('refuses a document over the size cap', () => {
    const big = { type: 'document', mediaType: 'text/plain', data: 'A'.repeat(Math.ceil(MAX_DOCUMENT_SIZE * 4 / 3) + 8), name: 'big' }
    assert.match(validateAttachments([big]), /exceeds 5MB limit/)
  })

  it('judges a document by the size it will estimate from its base64 length (the dashboard cap pair)', () => {
    // The validator does not decode: it estimates ceil(data.length * 3 / 4), which
    // rounds a file up to a multiple of 3 bytes. The dashboard refuses from
    // 5242879 bytes up for exactly that reason (document-utils.test.ts).
    const doc = (n) => ({ type: 'document', mediaType: 'application/pdf', data: Buffer.alloc(n, 0x61).toString('base64'), name: 'edge.pdf' })
    assert.equal(validateAttachments([doc(MAX_DOCUMENT_SIZE - 2)]), null)
    assert.match(validateAttachments([doc(MAX_DOCUMENT_SIZE - 1)]), /exceeds 5MB limit/)
    assert.match(validateAttachments([doc(MAX_DOCUMENT_SIZE)]), /exceeds 5MB limit/)
  })

  it('turns a text document into inline text and a pdf into a document block', () => {
    const blocks = buildContentBlocks('read these', [wireDocument('text/csv', 'a,b'), wireDocument('application/pdf', '%PDF')])
    assert.deepEqual(blocks[1], { type: 'text', text: '--- doc ---\na,b' })
    assert.equal(blocks[2].type, 'document')
  })

  it('keeps the dashboard document types equal to the server (both directions)', () => {
    const dashboard = dashboardList('ALLOWED_DOCUMENT_TYPES')
    assert.deepEqual(dashboard.filter((t) => !ALLOWED_DOC_TYPES.has(t)), [])
    assert.deepEqual([...ALLOWED_DOC_TYPES].filter((t) => !dashboard.includes(t)), [])
  })

  it('keeps the dashboard image types equal to the server (both directions)', () => {
    const src = readFileSync(join(here, '../../dashboard/src/utils/image-utils.ts'), 'utf8')
    const m = /ALLOWED_IMAGE_TYPES\s*=\s*\[([^\]]*)\]/.exec(src)
    assert.ok(m, 'could not find ALLOWED_IMAGE_TYPES in the dashboard')
    const dashboard = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
    assert.deepEqual(dashboard.filter((t) => !ALLOWED_IMAGE_TYPES.has(t)), [])
    assert.deepEqual([...ALLOWED_IMAGE_TYPES].filter((t) => !dashboard.includes(t)), [])
  })

  it('keeps the dashboard limits equal to the server', () => {
    const num = (name) => {
      const m = new RegExp(`${name} = ([0-9 *]+?) //`).exec(dashboardUtils)
      assert.ok(m, `could not find ${name}`)
      return m[1].split('*').reduce((a, b) => a * Number(b), 1)
    }
    assert.equal(num('MAX_DOCUMENT_SIZE'), MAX_DOCUMENT_SIZE)
    const count = /MAX_ATTACHMENT_COUNT = (\d+)/.exec(dashboardUtils)
    assert.ok(count, 'could not find MAX_ATTACHMENT_COUNT')
    assert.equal(Number(count[1]), MAX_ATTACHMENT_COUNT)
  })
})
